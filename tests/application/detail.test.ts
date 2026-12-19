import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { app } from "../../src/app.js";
import { prisma } from "../../src/lib/db.js";
import { APPLICATIONS, RECRUITMENTS, applyBody, loginAs, setupRecruitment, truncateAll } from "./helpers.js";

const url = (id: string) => `${APPLICATIONS}/${id}`;

beforeEach(async () => {
  await truncateAll();
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe("GET /applications/:id 지원서 상세", () => {
  describe("성공", () => {
    it("팀장은 지원서와 지원자 프로필(이름순 정렬)을 본다", async () => {
      const { leaderAgent, project, backendPP, recruitmentId } = await setupRecruitment();
      const { agent, user } = await loginAs("a");
      const react = await prisma.techStack.create({ data: { name: "react" } });
      const node = await prisma.techStack.create({ data: { name: "Node.js" } });
      await prisma.user.update({
        where: { id: user.id },
        data: {
          introduction: "프로필 소개",
          links: ["https://github.com/a"],
          // 기본 프로필의 기술 스택을 테스트 값으로 바꾼다(관심 포지션은 기본값 유지)
          techStacks: { deleteMany: {}, create: [{ techStackId: react.id }, { techStackId: node.id }] },
        },
      });
      const profilePosition = await prisma.position.findFirstOrThrow({ where: { name: "프로필 포지션 a" } });
      const applied = await agent
        .post(APPLICATIONS)
        .send(applyBody(recruitmentId, backendPP.id, { portfolioLinks: ["https://a.dev"] }));

      const res = await leaderAgent.get(url(applied.body.id));

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        id: applied.body.id,
        introduction: "안녕하세요, 백엔드 개발자입니다.",
        portfolioLinks: ["https://a.dev"],
        status: "SUBMITTED",
        waitlistRank: null,
        offeredAt: null,
        offerExpiresAt: null,
        acceptedAt: null,
        createdAt: applied.body.createdAt,
        applicant: {
          id: user.id,
          nickname: "a",
          deleted: false,
          introduction: "프로필 소개",
          links: ["https://github.com/a"],
          positions: [{ id: profilePosition.id, name: "프로필 포지션 a" }],
          techStacks: [
            { id: node.id, name: "Node.js" },
            { id: react.id, name: "react" },
          ],
        },
        position: { projectPositionId: backendPP.id, name: "백엔드" },
        recruitment: {
          id: recruitmentId,
          title: "팀원 모집",
          closedAt: null,
          selectionConfirmedAt: null,
          editedAt: null,
          deleted: false,
          project: { id: project.id, name: "MOP" },
        },
        editPhase: null,
        reapplied: false,
        positionRemoved: false,
      });
    });

    it("재지원한 지원서는 reapplied, editPhase AFTER", async () => {
      const { leaderAgent, backendPP, recruitmentId } = await setupRecruitment();
      const { agent } = await loginAs("a");
      await agent.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id));
      await leaderAgent.patch(`${RECRUITMENTS}/${recruitmentId}`).send({ title: "수정" });
      const again = await agent.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id));

      const res = await leaderAgent.get(url(again.body.id));

      expect(res.body).toMatchObject({ reapplied: true, editPhase: "AFTER" });
    });

    it("지원자 본인은 대체된 지원서·삭제된 공고의 지원서도 본다", async () => {
      const { leaderAgent, backendPP, recruitmentId } = await setupRecruitment();
      const { agent } = await loginAs("a");
      const old = await agent.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id));
      await leaderAgent.patch(`${RECRUITMENTS}/${recruitmentId}`).send({ title: "수정" });
      await agent.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id));
      await leaderAgent.delete(`${RECRUITMENTS}/${recruitmentId}`);

      const res = await agent.get(url(old.body.id));

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ status: "REPLACED", editPhase: "BEFORE", recruitment: { deleted: true } });
    });
  });

  describe("실패", () => {
    it("로그인하지 않으면 401", async () => {
      expect((await request(app).get(url(randomUUID()))).status).toBe(401);
    });

    it("id가 UUID가 아니면 400, 없는 지원서는 404", async () => {
      const { agent } = await loginAs("a");

      expect((await agent.get(url("x"))).status).toBe(400);
      const res = await agent.get(url(randomUUID()));
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: "지원서를 찾을 수 없습니다" });
    });

    it("팀장·본인이 아니면 403", async () => {
      const { backendPP, recruitmentId } = await setupRecruitment();
      const { agent } = await loginAs("a");
      const applied = await agent.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id));
      const { agent: other } = await loginAs("other");

      const res = await other.get(url(applied.body.id));

      expect(res.status).toBe(403);
      expect(res.body).toEqual({ error: "프로젝트 팀장과 지원자 본인만 볼 수 있습니다" });
    });

    it("팀장에게 대체된 지원서·삭제된 공고의 지원서는 404", async () => {
      const { leaderAgent, backendPP, recruitmentId } = await setupRecruitment();
      const { agent } = await loginAs("a");
      const old = await agent.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id));
      await leaderAgent.patch(`${RECRUITMENTS}/${recruitmentId}`).send({ title: "수정" });
      const again = await agent.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id));

      expect((await leaderAgent.get(url(old.body.id))).status).toBe(404);
      await leaderAgent.delete(`${RECRUITMENTS}/${recruitmentId}`);
      expect((await leaderAgent.get(url(again.body.id))).status).toBe(404);
    });

    it("팀장에게 마감된 공고의 지원서는 409, 지원자 본인은 200", async () => {
      const { leaderAgent, backendPP, recruitmentId } = await setupRecruitment();
      const { agent } = await loginAs("a");
      const applied = await agent.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id));
      await prisma.recruitment.update({ where: { id: recruitmentId }, data: { closedAt: new Date() } });

      expect((await leaderAgent.get(url(applied.body.id))).status).toBe(409);
      expect((await agent.get(url(applied.body.id))).status).toBe(200);
    });
  });
});
