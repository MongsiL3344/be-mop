import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { app } from "../../src/app.js";
import { processExpiredOffers } from "../../src/features/application/service.js";
import { prisma } from "../../src/lib/db.js";
import { APPLICATIONS, RECRUITMENTS, applyBody, loginAs, setupRecruitment, truncateAll } from "./helpers.js";

beforeEach(async () => {
  await truncateAll();
});

afterAll(async () => {
  await prisma.$disconnect();
});

// 배열의 i번째 값. 없으면 테스트 준비가 잘못된 것이므로 바로 실패시킨다
const nth = <T>(items: T[], i: number): T => {
  const item = items[i];
  if (item === undefined) throw new Error(`${i}번째 항목이 없습니다`);
  return item;
};

/**
 * 공고(백엔드 2명·Frontend 1명)에 지원자를 받고 선발을 확정한 상태.
 * 백엔드: be0·be1 합격, be2·be3 예비 1·2번 / Frontend: fe0 합격(예비 없음)
 */
const setupSelection = async () => {
  const base = await setupRecruitment();
  const apply = async (nickname: string, projectPositionId: string) => {
    const { agent, user } = await loginAs(nickname);
    const res = await agent.post(APPLICATIONS).send(applyBody(base.recruitmentId, projectPositionId));
    expect(res.status).toBe(201);
    return { agent, user, id: res.body.id as string };
  };
  const be = [];
  for (let i = 0; i < 4; i += 1) be.push(await apply(`be${i}`, base.backendPP.id));
  const fe0 = await apply("fe0", base.frontendPP.id);
  const confirmed = await base.leaderAgent.post(`${RECRUITMENTS}/${base.recruitmentId}/selection`).send({
    positions: [
      { projectPositionId: base.backendPP.id, offers: [nth(be, 0).id, nth(be, 1).id], waitlist: [nth(be, 2).id, nth(be, 3).id] },
      { projectPositionId: base.frontendPP.id, offers: [fe0.id] },
    ],
  });
  expect(confirmed.status).toBe(200);
  await prisma.notification.deleteMany();
  return { ...base, be, fe0 };
};

const stored = (id: string) => prisma.application.findUniqueOrThrow({ where: { id } });
const contentsOf = async (userId: string) =>
  (await prisma.notification.findMany({ where: { userId }, orderBy: { createdAt: "asc" }, select: { content: true } })).map(
    (n) => n.content,
  );
const closedAt = async (id: string) => (await prisma.recruitment.findUniqueOrThrow({ where: { id } })).closedAt;
const accept = (agent: ReturnType<typeof request.agent>, id: string) => agent.post(`${APPLICATIONS}/${id}/accept`);
const decline = (agent: ReturnType<typeof request.agent>, id: string) => agent.post(`${APPLICATIONS}/${id}/decline`);

describe("POST /applications/:id/accept 합류 제안 수락", () => {
  it("200이고 ACCEPTED가 되며, 그 포지션의 팀원으로 등록되고 팀장에게 알림이 간다", async () => {
    const { recruitmentId, project, backendPP, leader, be } = await setupSelection();
    const be0 = nth(be, 0);

    const res = await accept(be0.agent, be0.id);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: be0.id, status: "ACCEPTED", canReapply: false });
    expect((await stored(be0.id)).acceptedAt).not.toBeNull();
    const member = await prisma.projectMember.findFirstOrThrow({ where: { projectId: project.id, userId: be0.user.id } });
    expect(member).toMatchObject({ role: "MEMBER", projectPositionId: backendPP.id, leftAt: null });
    expect(await contentsOf(leader.id)).toEqual(["be0님이 「팀원 모집」 백엔드 포지션 합류 제안을 수락했어요. 새 팀원이 합류했어요!"]);
    expect(await closedAt(recruitmentId)).toBeNull();
  });

  it("포지션이 다 차면 남은 예비는 탈락하고, 모든 포지션이 끝나면 공고가 마감되며 새 공고를 올릴 수 있다", async () => {
    const { leaderAgent, recruitmentId, project, backendPP, leader, be, fe0 } = await setupSelection();

    await accept(nth(be, 0).agent, nth(be, 0).id);
    await accept(nth(be, 1).agent, nth(be, 1).id);

    expect((await stored(nth(be, 2).id)).status).toBe("REJECTED");
    expect((await stored(nth(be, 3).id)).status).toBe("REJECTED");
    expect(await contentsOf(nth(be, 2).user.id)).toEqual([
      "「팀원 모집」 백엔드 포지션 모집이 다 차서 이번에는 함께하지 못하게 됐어요. 지원해 주셔서 감사해요.",
    ]);
    // Frontend 합격자가 아직 응답 전이라 마감 전
    expect(await closedAt(recruitmentId)).toBeNull();

    await accept(fe0.agent, fe0.id);

    expect(await closedAt(recruitmentId)).not.toBeNull();
    expect(await contentsOf(leader.id)).toContain("「팀원 모집」 선발이 끝나 공고가 마감됐어요. 모집 3명 중 3명이 합류했어요.");
    expect(await prisma.projectMember.count({ where: { projectId: project.id, role: "MEMBER", leftAt: null } })).toBe(3);
    const next = await leaderAgent.post(RECRUITMENTS).send({
      projectId: project.id,
      title: "다음 모집",
      description: "본문",
      positions: [{ projectPositionId: backendPP.id, count: 1 }],
    });
    expect(next.status).toBe(201);
  });

  describe("실패", () => {
    it("로그인하지 않으면 401, 없는 지원서 404, 본인이 아니면 403", async () => {
      const { leaderAgent, be } = await setupSelection();

      const anon = await request(app).post(`${APPLICATIONS}/${nth(be, 0).id}/accept`);
      const missing = await accept(nth(be, 0).agent, randomUUID());
      const other = await accept(leaderAgent, nth(be, 0).id);

      expect([anon.status, missing.status, other.status]).toEqual([401, 404, 403]);
      expect(other.body).toEqual({ error: "본인의 합류 제안에만 응답할 수 있습니다" });
      expect((await stored(nth(be, 0).id)).status).toBe("OFFERED");
    });

    it("예비 합격자이거나 이미 응답한 제안이면 409", async () => {
      const { be } = await setupSelection();
      await accept(nth(be, 0).agent, nth(be, 0).id);

      const waitlisted = await accept(nth(be, 2).agent, nth(be, 2).id);
      const again = await decline(nth(be, 0).agent, nth(be, 0).id);

      expect(waitlisted.status).toBe(409);
      expect(waitlisted.body).toEqual({ error: "응답할 수 있는 합류 제안이 아닙니다" });
      expect(again.status).toBe(409);
      expect((await stored(nth(be, 0).id)).status).toBe("ACCEPTED");
    });

    it("응답 기한이 지났으면 409이고, 제안은 만료되며 다음 예비에게 넘어간다", async () => {
      const { be } = await setupSelection();
      await prisma.application.update({ where: { id: nth(be, 0).id }, data: { offerExpiresAt: new Date(Date.now() - 1000) } });

      const res = await accept(nth(be, 0).agent, nth(be, 0).id);

      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: "응답 기한이 지난 합류 제안입니다" });
      expect((await stored(nth(be, 0).id)).status).toBe("EXPIRED");
      expect((await stored(nth(be, 2).id)).status).toBe("OFFERED");
      expect(await prisma.projectMember.count({ where: { userId: nth(be, 0).user.id } })).toBe(0);
    });

    it("동시에 두 번 수락하면 하나만 성공하고 팀원 기록은 하나다", async () => {
      const { be } = await setupSelection();

      const results = await Promise.all([accept(nth(be, 0).agent, nth(be, 0).id), accept(nth(be, 0).agent, nth(be, 0).id)]);

      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(await prisma.projectMember.count({ where: { userId: nth(be, 0).user.id } })).toBe(1);
    });
  });
});

describe("POST /applications/:id/decline 합류 제안 거절", () => {
  it("200이고 DECLINED가 되며, 예비 1번이 새 24시간 기한으로 합격하고 알림이 간다", async () => {
    const { leader, be } = await setupSelection();

    const before = Date.now();
    const res = await decline(nth(be, 0).agent, nth(be, 0).id);

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("DECLINED");
    const promoted = await stored(nth(be, 2).id);
    expect(promoted.status).toBe("OFFERED");
    expect(promoted.offeredAt?.getTime()).toBeGreaterThanOrEqual(before - 1000);
    const { offeredAt, offerExpiresAt } = promoted;
    expect(offeredAt && offerExpiresAt && offerExpiresAt.getTime() - offeredAt.getTime()).toBe(24 * 60 * 60 * 1000);
    expect((await stored(nth(be, 3).id)).status).toBe("WAITLISTED");
    expect(await contentsOf(nth(be, 2).user.id)).toEqual([
      "「팀원 모집」 백엔드 포지션 예비 차례가 와서 합격했어요! 24시간 안에 합류 제안에 응답해 주세요.",
    ]);
    expect(await contentsOf(leader.id)).toEqual(["be0님이 「팀원 모집」 백엔드 포지션 합류 제안을 거절했어요."]);
    expect(await prisma.projectMember.count({ where: { userId: nth(be, 0).user.id } })).toBe(0);
  });

  it("예비가 없는 포지션에서 거절하고 남은 제안·예비가 없으면 인원을 못 채워도 공고가 마감된다", async () => {
    const { recruitmentId, leader, be, fe0 } = await setupSelection();
    await accept(nth(be, 0).agent, nth(be, 0).id);
    await accept(nth(be, 1).agent, nth(be, 1).id);

    await decline(fe0.agent, fe0.id);

    expect(await closedAt(recruitmentId)).not.toBeNull();
    expect(await contentsOf(leader.id)).toContain("「팀원 모집」 선발이 끝나 공고가 마감됐어요. 모집 3명 중 2명이 합류했어요.");
  });
});

describe("응답 기한 만료 처리", () => {
  it("processExpiredOffers: 기한 지난 제안은 EXPIRED, 다음 예비가 합격하고 지원자·팀장에게 알림이 간다", async () => {
    const { leader, be, fe0 } = await setupSelection();
    await prisma.application.update({ where: { id: nth(be, 1).id }, data: { offerExpiresAt: new Date(Date.now() - 1000) } });

    await processExpiredOffers();

    expect((await stored(nth(be, 1).id)).status).toBe("EXPIRED");
    expect((await stored(nth(be, 0).id)).status).toBe("OFFERED");
    expect((await stored(fe0.id)).status).toBe("OFFERED");
    expect((await stored(nth(be, 2).id)).status).toBe("OFFERED");
    expect((await stored(nth(be, 3).id)).status).toBe("WAITLISTED");
    expect(await contentsOf(nth(be, 1).user.id)).toEqual([
      "「팀원 모집」 백엔드 포지션 합류 제안의 응답 기한이 지나 다음 지원자에게 차례가 넘어갔어요.",
    ]);
    expect(await contentsOf(leader.id)).toEqual(["be1님이 「팀원 모집」 백엔드 포지션 합류 제안에 기한 안에 응답하지 않았어요."]);

    // 다시 돌려도 바뀌는 것이 없다
    await processExpiredOffers();
    expect(await prisma.application.count({ where: { status: "OFFERED" } })).toBe(3);
  });

  it("타이머를 기다리지 않아도 내 지원 내역을 조회하면 만료가 반영된다", async () => {
    const { be } = await setupSelection();
    await prisma.application.update({ where: { id: nth(be, 0).id }, data: { offerExpiresAt: new Date(Date.now() - 1000) } });

    const mine = await nth(be, 0).agent.get(`${APPLICATIONS}/me`);
    const waiting = await nth(be, 2).agent.get(`${APPLICATIONS}/me`);

    expect(mine.body.items[0].status).toBe("EXPIRED");
    expect(waiting.body.items[0].status).toBe("OFFERED");
  });
});
