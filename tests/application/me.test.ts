import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { app } from "../../src/app.js";
import { prisma } from "../../src/lib/db.js";
import { APPLICATIONS, RECRUITMENTS, applyBody, loginAs, setupRecruitment, truncateAll } from "./helpers.js";

const ME = `${APPLICATIONS}/me`;

beforeEach(async () => {
  await truncateAll();
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe("GET /applications/me 내 지원 내역", () => {
  describe("성공", () => {
    it("지원서가 없으면 빈 목록", async () => {
      const { agent } = await loginAs("applicant");

      const res = await agent.get(ME);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ items: [] });
    });

    it("본인 지원서만 최신순으로, 대체된 지원서도 포함해 응답한다", async () => {
      const { leaderAgent, backendPP, frontendPP, recruitmentId } = await setupRecruitment();
      const { agent } = await loginAs("applicant");
      const { agent: other } = await loginAs("other");
      await other.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id));
      const first = await agent.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id));
      await leaderAgent.patch(`${RECRUITMENTS}/${recruitmentId}`).send({ title: "수정" });
      const second = await agent.post(APPLICATIONS).send(applyBody(recruitmentId, frontendPP.id));

      const res = await agent.get(ME);

      expect(res.status).toBe(200);
      expect(res.body.items.map((a: { id: string; status: string }) => [a.id, a.status])).toEqual([
        [second.body.id, "SUBMITTED"],
        [first.body.id, "REPLACED"],
      ]);
    });

    it("수정 전에 낸 제출 지원서는 editedAfterApply·canReapply가 true", async () => {
      const { leaderAgent, backendPP, recruitmentId } = await setupRecruitment();
      const { agent } = await loginAs("applicant");
      await agent.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id));
      expect((await agent.get(ME)).body.items[0]).toMatchObject({ editedAfterApply: false, canReapply: false });

      await leaderAgent.patch(`${RECRUITMENTS}/${recruitmentId}`).send({ description: "바뀐 본문" });
      const [item] = (await agent.get(ME)).body.items;

      expect(item).toMatchObject({ editedAfterApply: true, canReapply: true, positionRemoved: false });
      expect(item.recruitment.editedAt).not.toBeNull();
    });

    it("지원한 포지션이 수정으로 빠지면 positionRemoved가 true", async () => {
      const { leaderAgent, backendPP, frontendPP, recruitmentId } = await setupRecruitment();
      const { agent } = await loginAs("applicant");
      await agent.post(APPLICATIONS).send(applyBody(recruitmentId, frontendPP.id));

      await leaderAgent
        .patch(`${RECRUITMENTS}/${recruitmentId}`)
        .send({ positions: [{ projectPositionId: backendPP.id, count: 1 }] });

      expect((await agent.get(ME)).body.items[0]).toMatchObject({ positionRemoved: true, canReapply: true });
    });

    it("공고가 삭제되면 비활성·deleted로 보이고 다시 지원할 수 없다", async () => {
      const { leaderAgent, backendPP, recruitmentId } = await setupRecruitment();
      const { agent } = await loginAs("applicant");
      await agent.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id));
      await leaderAgent.patch(`${RECRUITMENTS}/${recruitmentId}`).send({ title: "수정" });

      await leaderAgent.delete(`${RECRUITMENTS}/${recruitmentId}`);
      const [item] = (await agent.get(ME)).body.items;

      expect(item).toMatchObject({ status: "INACTIVE", canReapply: false, recruitment: { deleted: true } });
    });

    it("recruitmentId를 주면 그 공고의 지원서만", async () => {
      const first = await setupRecruitment();
      const { agent } = await loginAs("applicant");
      await agent.post(APPLICATIONS).send(applyBody(first.recruitmentId, first.backendPP.id));

      const mine = await agent.get(ME).query({ recruitmentId: first.recruitmentId });
      const none = await agent.get(ME).query({ recruitmentId: randomUUID() });

      expect(mine.body.items).toHaveLength(1);
      expect(none.body.items).toEqual([]);
    });
  });

  describe("실패", () => {
    it("로그인하지 않으면 401", async () => {
      const res = await request(app).get(ME);

      expect(res.status).toBe(401);
    });

    it("recruitmentId가 UUID가 아니면 400", async () => {
      const { agent } = await loginAs("applicant");

      const res = await agent.get(ME).query({ recruitmentId: "x" });

      expect(res.status).toBe(400);
    });
  });
});
