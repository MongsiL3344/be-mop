import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/db.js";
import { APPLICATIONS, RECRUITMENTS, applyBody, loginAs, setupRecruitment, truncateAll } from "../application/helpers.js";

beforeEach(async () => {
  await truncateAll();
});

afterAll(async () => {
  await prisma.$disconnect();
});

const notificationsOf = (userId: string) =>
  prisma.notification.findMany({ where: { userId }, select: { content: true } });

describe("공고 수정·등록·삭제가 지원서에 주는 영향", () => {
  describe("PATCH /recruitments/:id 수정", () => {
    it("editedAt을 기록하고 응답에 담는다", async () => {
      const { leaderAgent, recruitmentId } = await setupRecruitment();

      const res = await leaderAgent.patch(`${RECRUITMENTS}/${recruitmentId}`).send({ title: "수정" });

      expect(res.status).toBe(200);
      expect(res.body.editedAt).not.toBeNull();
      expect(res.body.editedAt).toBe(res.body.updatedAt);
    });

    it("제출 상태 지원자에게 수정 알림을 보내고, 포지션이 빠진 지원자에게는 그 사실을 알린다", async () => {
      const { leaderAgent, backendPP, frontendPP, recruitmentId } = await setupRecruitment();
      const { agent: a, user: userA } = await loginAs("a");
      const { agent: b, user: userB } = await loginAs("b");
      await a.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id));
      await b.post(APPLICATIONS).send(applyBody(recruitmentId, frontendPP.id));

      await leaderAgent
        .patch(`${RECRUITMENTS}/${recruitmentId}`)
        .send({ title: "새 제목", positions: [{ projectPositionId: backendPP.id, count: 2 }] });

      expect(await notificationsOf(userA.id)).toEqual([
        { content: "지원한 「새 제목」 공고가 수정됐어요. 바뀐 내용을 확인하고 한 번 더 지원할 수 있어요." },
      ]);
      expect(await notificationsOf(userB.id)).toEqual([
        { content: "지원한 「새 제목」 공고에서 'Frontend' 모집이 빠졌어요. 다른 포지션으로 다시 지원할 수 있어요." },
      ]);
    });

    it("대체된 지원서·탈퇴한 지원자에게는 보내지 않고, 팀장에게도 보내지 않는다", async () => {
      const { leaderAgent, leader, backendPP, recruitmentId } = await setupRecruitment();
      const { agent: a, user: userA } = await loginAs("a");
      const { agent: gone, user: goneUser } = await loginAs("gone");
      await a.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id));
      await gone.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id));
      await prisma.user.update({ where: { id: goneUser.id }, data: { deletedAt: new Date() } });
      await leaderAgent.patch(`${RECRUITMENTS}/${recruitmentId}`).send({ title: "1차" });
      await a.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id)); // 재지원 → 이전 것은 대체됨

      const res = await leaderAgent.patch(`${RECRUITMENTS}/${recruitmentId}`).send({ title: "2차" });

      expect(res.status).toBe(200);
      // a: 1차 수정 알림 1개 + 재지원서(2차 수정 전에 냄) 기준 2차 수정 알림 1개
      expect((await notificationsOf(userA.id)).map((n) => n.content)).toHaveLength(2);
      expect(await notificationsOf(goneUser.id)).toEqual([]);
      // 팀장에게 공고 수정 알림은 없다(새 지원자 알림은 별개)
      expect((await notificationsOf(leader.id)).filter((n) => n.content.includes("공고가 수정됐어요"))).toEqual([]);
    });

    it("지원서가 없으면 알림 없이 수정만 된다", async () => {
      const { leaderAgent, recruitmentId } = await setupRecruitment();

      const res = await leaderAgent.patch(`${RECRUITMENTS}/${recruitmentId}`).send({ title: "수정" });

      expect(res.status).toBe(200);
      expect(await prisma.notification.count()).toBe(0);
    });
  });

  describe("새 공고 등록 / 공고 삭제", () => {
    it("새 공고를 등록하면 이전 공고의 제출 지원서는 비활성이 된다", async () => {
      const { leaderAgent, project, backendPP, recruitmentId } = await setupRecruitment();
      const { agent } = await loginAs("a");
      const applied = await agent.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id));

      const res = await leaderAgent.post(RECRUITMENTS).send({
        projectId: project.id,
        title: "새 공고",
        description: "본문",
        positions: [{ projectPositionId: backendPP.id, count: 1 }],
      });

      expect(res.status).toBe(201);
      expect((await prisma.application.findUniqueOrThrow({ where: { id: applied.body.id } })).status).toBe("INACTIVE");
    });

    it("공고를 삭제하면 제출 지원서는 비활성이 되고, 대체된 지원서는 그대로다", async () => {
      const { leaderAgent, backendPP, recruitmentId } = await setupRecruitment();
      const { agent } = await loginAs("a");
      const first = await agent.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id));
      await leaderAgent.patch(`${RECRUITMENTS}/${recruitmentId}`).send({ title: "수정" });
      const second = await agent.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id));

      expect((await leaderAgent.delete(`${RECRUITMENTS}/${recruitmentId}`)).status).toBe(204);

      const status = async (id: string) => (await prisma.application.findUniqueOrThrow({ where: { id } })).status;
      expect(await status(first.body.id)).toBe("REPLACED");
      expect(await status(second.body.id)).toBe("INACTIVE");
    });
  });
});
