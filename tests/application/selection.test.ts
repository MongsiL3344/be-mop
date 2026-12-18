import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { app } from "../../src/app.js";
import { prisma } from "../../src/lib/db.js";
import { APPLICATIONS, RECRUITMENTS, applyBody, loginAs, setupRecruitment, truncateAll } from "./helpers.js";

const url = (id: string) => `${RECRUITMENTS}/${id}/selection`;

beforeEach(async () => {
  await truncateAll();
});

afterAll(async () => {
  await prisma.$disconnect();
});

/** 공고(백엔드 2명·Frontend 1명)에 백엔드 지원자 n명, Frontend 지원자 m명이 지원한 상태 */
const setupApplicants = async (backendCount: number, frontendCount: number) => {
  const base = await setupRecruitment();
  const apply = async (nickname: string, projectPositionId: string) => {
    const { agent, user } = await loginAs(nickname);
    const res = await agent.post(APPLICATIONS).send(applyBody(base.recruitmentId, projectPositionId));
    expect(res.status).toBe(201);
    return { agent, user, id: res.body.id as string };
  };
  const backend = [];
  for (let i = 0; i < backendCount; i += 1) backend.push(await apply(`be${i}`, base.backendPP.id));
  const frontend = [];
  for (let i = 0; i < frontendCount; i += 1) frontend.push(await apply(`fe${i}`, base.frontendPP.id));
  return { ...base, backend, frontend };
};

// 배열의 i번째 값. 없으면 테스트 준비가 잘못된 것이므로 바로 실패시킨다
const nth = <T>(items: T[], i: number): T => {
  const item = items[i];
  if (item === undefined) throw new Error(`${i}번째 항목이 없습니다`);
  return item;
};

const stored = (id: string) => prisma.application.findUniqueOrThrow({ where: { id } });

describe("POST /recruitments/:id/selection 선발 확정", () => {
  describe("성공", () => {
    it("합격자는 제안(응답 기한 24시간), 예비는 번호, 나머지는 탈락이 되고 공고에 확정 시각이 기록된다", async () => {
      const { leaderAgent, recruitmentId, backendPP, frontendPP, backend, frontend } = await setupApplicants(4, 2);

      const res = await leaderAgent.post(url(recruitmentId)).send({
        positions: [
          { projectPositionId: backendPP.id, offers: [nth(backend, 0).id, nth(backend, 1).id], waitlist: [nth(backend, 3).id, nth(backend, 2).id] },
          { projectPositionId: frontendPP.id, offers: [nth(frontend, 1).id] },
        ],
      });

      expect(res.status).toBe(200);
      // 표: 합격 → 예비(포지션·번호순) → 탈락
      expect(res.body.recruitment.selectionConfirmedAt).not.toBeNull();
      expect(res.body.items.map((i: { id: string; status: string; waitlistRank: number | null }) => [i.id, i.status, i.waitlistRank])).toEqual([
        [nth(frontend, 1).id, "OFFERED", null],
        [nth(backend, 1).id, "OFFERED", null],
        [nth(backend, 0).id, "OFFERED", null],
        [nth(backend, 3).id, "WAITLISTED", 1],
        [nth(backend, 2).id, "WAITLISTED", 2],
        [nth(frontend, 0).id, "REJECTED", null],
      ]);

      const offered = await stored(nth(backend, 0).id);
      expect(offered.status).toBe("OFFERED");
      expect(offered.offeredAt).not.toBeNull();
      const { offeredAt, offerExpiresAt } = offered;
      expect(offeredAt && offerExpiresAt && offerExpiresAt.getTime() - offeredAt.getTime()).toBe(24 * 60 * 60 * 1000);
      expect(await stored(nth(backend, 2).id)).toMatchObject({ status: "WAITLISTED", waitlistRank: 2, offeredAt: null });
      expect((await stored(nth(frontend, 0).id)).status).toBe("REJECTED");
      const recruitment = await prisma.recruitment.findUniqueOrThrow({ where: { id: recruitmentId } });
      expect(recruitment.selectionConfirmedAt).not.toBeNull();
      expect(recruitment.closedAt).toBeNull();
    });

    it("합격·예비·탈락 지원자에게 알림을 보낸다", async () => {
      const { leaderAgent, recruitmentId, backendPP, backend } = await setupApplicants(4, 0);

      await leaderAgent.post(url(recruitmentId)).send({
        positions: [{ projectPositionId: backendPP.id, offers: [nth(backend, 0).id, nth(backend, 1).id], waitlist: [nth(backend, 2).id] }],
      });

      const contentOf = async (userId: string) =>
        (await prisma.notification.findMany({ where: { userId }, select: { content: true } })).map((n) => n.content);
      expect(await contentOf(nth(backend, 0).user.id)).toEqual([
        "「팀원 모집」 백엔드 포지션에 합격했어요! 24시간 안에 합류 제안에 응답해 주세요.",
      ]);
      expect(await contentOf(nth(backend, 2).user.id)).toEqual([
        "「팀원 모집」 백엔드 포지션 예비 1번으로 선정됐어요. 합격자가 제안을 거절하면 차례가 와요.",
      ]);
      expect(await contentOf(nth(backend, 3).user.id)).toEqual([
        "「팀원 모집」 공고에 지원해 주셔서 감사해요. 아쉽게도 이번에는 함께하지 못하게 됐어요.",
      ]);
    });

    it("합격자를 모집 인원보다 적게 뽑을 수 있다", async () => {
      const { leaderAgent, recruitmentId, backendPP, backend } = await setupApplicants(2, 0);

      const res = await leaderAgent.post(url(recruitmentId)).send({
        positions: [{ projectPositionId: backendPP.id, offers: [nth(backend, 0).id] }],
      });

      expect(res.status).toBe(200);
      expect((await stored(nth(backend, 1).id)).status).toBe("REJECTED");
    });

    it("확정 뒤: 지원·공고 수정·삭제·새 공고 등록은 409, 표는 볼 수 있고 내 공고는 선발 중", async () => {
      const { leaderAgent, project, recruitmentId, backendPP, backend } = await setupApplicants(1, 0);
      await leaderAgent.post(url(recruitmentId)).send({ positions: [{ projectPositionId: backendPP.id, offers: [nth(backend, 0).id] }] });
      const { agent: late } = await loginAs("late");

      const apply = await late.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id));
      const patch = await leaderAgent.patch(`${RECRUITMENTS}/${recruitmentId}`).send({ title: "x" });
      const del = await leaderAgent.delete(`${RECRUITMENTS}/${recruitmentId}`);
      const post = await leaderAgent.post(RECRUITMENTS).send({
        projectId: project.id,
        title: "새 공고",
        description: "본문",
        positions: [{ projectPositionId: backendPP.id, count: 1 }],
      });

      expect([apply.status, patch.status, del.status, post.status]).toEqual([409, 409, 409, 409]);
      expect(apply.body).toEqual({ error: "선발이 진행 중인 공고에는 지원할 수 없습니다" });
      expect(patch.body).toEqual({ error: "선발을 확정한 공고는 수정할 수 없습니다" });
      expect(del.body).toEqual({ error: "선발이 진행 중인 공고는 삭제할 수 없습니다" });
      expect(post.body).toEqual({ error: "선발이 진행 중인 공고가 있어 새 공고를 올릴 수 없습니다" });
      expect((await leaderAgent.get(`${RECRUITMENTS}/${recruitmentId}/applications`)).status).toBe(200);
      expect((await leaderAgent.get(`${RECRUITMENTS}/mine`)).body.items[0].status).toBe("SELECTING");
      const mine = await nth(backend, 0).agent.get(`${APPLICATIONS}/me`);
      expect(mine.body.items[0]).toMatchObject({ status: "OFFERED", canReapply: false });
      expect(mine.body.items[0].offerExpiresAt).not.toBeNull();
    });

    it("수정 전에 지원한 사람도 선발 확정 뒤에는 다시 지원할 수 없다", async () => {
      const { leaderAgent, recruitmentId, backendPP, backend } = await setupApplicants(2, 0);
      await leaderAgent.patch(`${RECRUITMENTS}/${recruitmentId}`).send({ title: "수정" });
      await leaderAgent.post(url(recruitmentId)).send({ positions: [{ projectPositionId: backendPP.id, offers: [nth(backend, 0).id] }] });

      const res = await nth(backend, 1).agent.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id));

      expect(res.status).toBe(409);
    });
  });

  describe("실패", () => {
    it("로그인하지 않으면 401", async () => {
      const { recruitmentId, backendPP, backend } = await setupApplicants(1, 0);

      const res = await request(app).post(url(recruitmentId)).send({ positions: [{ projectPositionId: backendPP.id, offers: [nth(backend, 0).id] }] });

      expect(res.status).toBe(401);
    });

    it("없는 공고 404, 팀장이 아니면 403", async () => {
      const { recruitmentId, backendPP, backend } = await setupApplicants(1, 0);
      const body = { positions: [{ projectPositionId: backendPP.id, offers: [nth(backend, 0).id] }] };

      const missing = await nth(backend, 0).agent.post(url(randomUUID())).send(body);
      const notLeader = await nth(backend, 0).agent.post(url(recruitmentId)).send(body);

      expect(missing.status).toBe(404);
      expect(notLeader.status).toBe(403);
      expect(notLeader.body).toEqual({ error: "프로젝트 팀장만 선발할 수 있습니다" });
    });

    it("마감된 공고·이미 확정한 공고는 409이고, 두 번째 확정은 상태를 바꾸지 않는다", async () => {
      const { leaderAgent, recruitmentId, backendPP, backend } = await setupApplicants(2, 0);
      const first = { positions: [{ projectPositionId: backendPP.id, offers: [nth(backend, 0).id] }] };
      await leaderAgent.post(url(recruitmentId)).send(first);

      const again = await leaderAgent.post(url(recruitmentId)).send({
        positions: [{ projectPositionId: backendPP.id, offers: [nth(backend, 1).id] }],
      });

      expect(again.status).toBe(409);
      expect(again.body).toEqual({ error: "이미 선발을 확정한 공고입니다" });
      expect((await stored(nth(backend, 1).id)).status).toBe("REJECTED");

      await prisma.recruitment.update({ where: { id: recruitmentId }, data: { closedAt: new Date(), selectionConfirmedAt: null } });
      const closed = await leaderAgent.post(url(recruitmentId)).send(first);
      expect(closed.status).toBe(409);
      expect(closed.body).toEqual({ error: "마감된 공고입니다" });
    });

    it.each([
      ["합격자가 모집 인원보다 많음", (b: string[]) => ({ offers: [nth(b, 0), nth(b, 1), nth(b, 2)] }), "합격자는 모집 인원보다 많을 수 없습니다"],
      ["합격자를 다 뽑지 않고 예비를 둠", (b: string[]) => ({ offers: [nth(b, 0)], waitlist: [nth(b, 1)] }), "예비 합격자는 합격자를 모집 인원만큼 뽑은 포지션에서만 둘 수 있습니다"],
      [
        "합격+예비가 3배 초과",
        (b: string[]) => ({ offers: [nth(b, 0), nth(b, 1)], waitlist: [nth(b, 2), nth(b, 3), nth(b, 4), nth(b, 5), nth(b, 6)] }),
        "합격자와 예비 합격자는 모집 인원의 3배까지 뽑을 수 있습니다",
      ],
      ["합격자가 한 명도 없음", () => ({ offers: [] }), "합격자를 한 명 이상 뽑아야 합니다"],
    ])("%s이면 400이고 아무것도 바뀌지 않는다", async (_name, pick, message) => {
      const { leaderAgent, recruitmentId, backendPP, backend } = await setupApplicants(7, 0);

      const res = await leaderAgent.post(url(recruitmentId)).send({
        positions: [{ projectPositionId: backendPP.id, ...pick(backend.map((b) => b.id)) }],
      });

      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: message });
      expect(await prisma.application.count({ where: { status: "SUBMITTED" } })).toBe(7);
      expect((await prisma.recruitment.findUniqueOrThrow({ where: { id: recruitmentId } })).selectionConfirmedAt).toBeNull();
    });

    it("공고에서 모집하지 않는 포지션이면 400", async () => {
      const { leaderAgent, recruitmentId, backend } = await setupApplicants(1, 0);

      const res = await leaderAgent.post(url(recruitmentId)).send({ positions: [{ projectPositionId: randomUUID(), offers: [nth(backend, 0).id] }] });

      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: "공고에서 모집하지 않는 포지션입니다" });
    });

    it("지원한 포지션과 다른 포지션으로 뽑으면 400", async () => {
      const { leaderAgent, recruitmentId, frontendPP, backend } = await setupApplicants(1, 0);

      const res = await leaderAgent.post(url(recruitmentId)).send({ positions: [{ projectPositionId: frontendPP.id, offers: [nth(backend, 0).id] }] });

      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: "지원한 포지션과 다른 포지션으로 선발할 수 없습니다" });
    });

    it("검토 중이 아닌 지원서(대체됨·없는 지원서)를 고르면 400", async () => {
      const { leaderAgent, recruitmentId, backendPP, backend } = await setupApplicants(1, 0);
      await leaderAgent.patch(`${RECRUITMENTS}/${recruitmentId}`).send({ title: "수정" });
      const again = await nth(backend, 0).agent.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id));
      expect(again.status).toBe(201);

      const replaced = await leaderAgent.post(url(recruitmentId)).send({ positions: [{ projectPositionId: backendPP.id, offers: [nth(backend, 0).id] }] });
      const missing = await leaderAgent.post(url(recruitmentId)).send({ positions: [{ projectPositionId: backendPP.id, offers: [randomUUID()] }] });

      expect(replaced.status).toBe(400);
      expect(replaced.body).toEqual({ error: "검토 중인 지원서만 선발할 수 있습니다" });
      expect(missing.status).toBe(400);
    });

    it("같은 지원서를 두 번 고르거나 같은 포지션을 두 번 쓰면 400", async () => {
      const { leaderAgent, recruitmentId, backendPP, backend } = await setupApplicants(2, 0);

      const dupApp = await leaderAgent.post(url(recruitmentId)).send({
        positions: [{ projectPositionId: backendPP.id, offers: [nth(backend, 0).id, nth(backend, 0).id] }],
      });
      const dupPos = await leaderAgent.post(url(recruitmentId)).send({
        positions: [
          { projectPositionId: backendPP.id, offers: [nth(backend, 0).id] },
          { projectPositionId: backendPP.id, offers: [nth(backend, 1).id] },
        ],
      });

      expect(dupApp.status).toBe(400);
      expect(dupPos.status).toBe(400);
    });

    it("동시에 두 번 확정하면 하나만 성공한다", async () => {
      const { leaderAgent, recruitmentId, backendPP, backend } = await setupApplicants(2, 0);
      const body = (id: string) => ({ positions: [{ projectPositionId: backendPP.id, offers: [id] }] });

      const results = await Promise.all([
        leaderAgent.post(url(recruitmentId)).send(body(nth(backend, 0).id)),
        leaderAgent.post(url(recruitmentId)).send(body(nth(backend, 1).id)),
      ]);

      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(await prisma.application.count({ where: { status: "OFFERED" } })).toBe(1);
    });
  });
});
