import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { app } from "../../src/app.js";
import { prisma } from "../../src/lib/db.js";
import { APPLICATIONS, RECRUITMENTS, applyBody, loginAs, setupRecruitment, truncateAll } from "./helpers.js";

const url = (id: string) => `${RECRUITMENTS}/${id}/applications`;

beforeEach(async () => {
  await truncateAll();
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe("GET /recruitments/:id/applications 팀장용 지원서 표", () => {
  describe("성공", () => {
    it("수정한 적 없는 공고: 최신순, editPhase는 null", async () => {
      const { leaderAgent, backendPP, frontendPP, recruitmentId } = await setupRecruitment();
      const { agent: a, user: userA } = await loginAs("a");
      const { agent: b, user: userB } = await loginAs("b");
      const first = await a.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id));
      const second = await b.post(APPLICATIONS).send(applyBody(recruitmentId, frontendPP.id));

      const res = await leaderAgent.get(url(recruitmentId));

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        recruitment: {
          id: recruitmentId,
          title: "팀원 모집",
          editedAt: null,
          selectionConfirmedAt: null,
          positions: [
            { projectPositionId: frontendPP.id, name: "Frontend", count: 1 },
            { projectPositionId: backendPP.id, name: "백엔드", count: 2 },
          ],
        },
        items: [
          {
            id: second.body.id,
            status: "SUBMITTED",
            waitlistRank: null,
            offerExpiresAt: null,
            createdAt: second.body.createdAt,
            applicant: { id: userB.id, nickname: "b", deleted: false },
            position: { projectPositionId: frontendPP.id, name: "Frontend" },
            editPhase: null,
            reapplied: false,
            positionRemoved: false,
          },
          expect.objectContaining({ id: first.body.id, applicant: { id: userA.id, nickname: "a", deleted: false } }),
        ],
      });
    });

    it("수정 뒤: 수정 이전/이후 구분, 재지원자는 재지원 시각으로 맨 위·이전 지원서는 빠짐, 빠진 포지션 표시", async () => {
      const { leaderAgent, backendPP, frontendPP, recruitmentId } = await setupRecruitment();
      const { agent: a } = await loginAs("a");
      const { agent: b } = await loginAs("b");
      const { agent: c } = await loginAs("c");
      const aOld = await a.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id));
      const bOld = await b.post(APPLICATIONS).send(applyBody(recruitmentId, frontendPP.id));
      await leaderAgent
        .patch(`${RECRUITMENTS}/${recruitmentId}`)
        .send({ positions: [{ projectPositionId: backendPP.id, count: 2 }] });
      const cNew = await c.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id));
      const aNew = await a.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id));

      const res = await leaderAgent.get(url(recruitmentId));

      expect(res.status).toBe(200);
      expect(res.body.recruitment.editedAt).not.toBeNull();
      const rows = res.body.items.map((i: { id: string; editPhase: string; reapplied: boolean; positionRemoved: boolean }) => [
        i.id,
        i.editPhase,
        i.reapplied,
        i.positionRemoved,
      ]);
      expect(rows).toEqual([
        [aNew.body.id, "AFTER", true, false],
        [cNew.body.id, "AFTER", false, false],
        [bOld.body.id, "BEFORE", false, true],
      ]);
      expect(rows.map((r: string[]) => r[0])).not.toContain(aOld.body.id);
    });

    it("탈퇴한 지원자는 deleted로 표시된다", async () => {
      const { leaderAgent, backendPP, recruitmentId } = await setupRecruitment();
      const { agent, user } = await loginAs("gone");
      await agent.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id));
      await prisma.user.update({ where: { id: user.id }, data: { deletedAt: new Date() } });

      const res = await leaderAgent.get(url(recruitmentId));

      expect(res.body.items[0].applicant.deleted).toBe(true);
    });
  });

  describe("실패", () => {
    it("로그인하지 않으면 401", async () => {
      const { recruitmentId } = await setupRecruitment();

      expect((await request(app).get(url(recruitmentId))).status).toBe(401);
    });

    it("없는 공고·삭제된 공고는 404", async () => {
      const { leaderAgent, recruitmentId } = await setupRecruitment();
      expect((await leaderAgent.get(url(randomUUID()))).status).toBe(404);

      await leaderAgent.delete(`${RECRUITMENTS}/${recruitmentId}`);

      expect((await leaderAgent.get(url(recruitmentId))).status).toBe(404);
    });

    it("팀장이 아니면(지원자 포함) 403", async () => {
      const { backendPP, recruitmentId } = await setupRecruitment();
      const { agent } = await loginAs("a");
      await agent.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id));

      const res = await agent.get(url(recruitmentId));

      expect(res.status).toBe(403);
      expect(res.body).toEqual({ error: "프로젝트 팀장만 지원서를 볼 수 있습니다" });
    });

    it("마감된 공고는 409", async () => {
      const { leaderAgent, recruitmentId } = await setupRecruitment();
      await prisma.recruitment.update({ where: { id: recruitmentId }, data: { closedAt: new Date() } });

      const res = await leaderAgent.get(url(recruitmentId));

      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: "마감된 공고의 지원서는 볼 수 없습니다" });
    });
  });
});
