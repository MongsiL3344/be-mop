import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { app } from "../../src/app.js";
import { prisma } from "../../src/lib/db.js";
import { APPLICATIONS, ISO, RECRUITMENTS, UUID, applyBody, loginAs, setupRecruitment, truncateAll } from "./helpers.js";

beforeEach(async () => {
  await truncateAll();
});

afterAll(async () => {
  await prisma.$disconnect();
});

const statusOf = async (id: string) => (await prisma.application.findUniqueOrThrow({ where: { id } })).status;

describe("POST /applications 지원서 제출", () => {
  describe("성공", () => {
    it("201이고 포지션·공고·계산된 상태를 담아 응답하며 제출 상태로 저장된다", async () => {
      const { project, backendPP, recruitmentId } = await setupRecruitment();
      const { agent } = await loginAs("applicant");

      const res = await agent.post(APPLICATIONS).send(
        applyBody(recruitmentId, backendPP.id, {
          introduction: "  첫째 줄\n둘째 줄 ",
          portfolioLinks: [" https://github.com/me ", "http://blog.example.com/post"],
        }),
      );

      expect(res.status).toBe(201);
      expect(res.body).toEqual({
        id: expect.stringMatching(UUID),
        introduction: "첫째 줄\n둘째 줄",
        portfolioLinks: ["https://github.com/me", "http://blog.example.com/post"],
        status: "SUBMITTED",
        waitlistRank: null,
        offeredAt: null,
        offerExpiresAt: null,
        acceptedAt: null,
        createdAt: expect.stringMatching(ISO),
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
        editedAfterApply: false,
        positionRemoved: false,
        canReapply: false,
      });
    });

    it("포트폴리오 링크를 생략하면 빈 목록이다", async () => {
      const { backendPP, recruitmentId } = await setupRecruitment();
      const { agent } = await loginAs("applicant");

      const res = await agent.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id));

      expect(res.status).toBe(201);
      expect(res.body.portfolioLinks).toEqual([]);
    });

    it("공고가 수정되기 전에 지원했으면 한 번 더 지원할 수 있고, 이전 지원서는 대체됨이 된다", async () => {
      const { leaderAgent, backendPP, frontendPP, recruitmentId } = await setupRecruitment();
      const { agent } = await loginAs("applicant");
      const first = await agent.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id));
      expect((await leaderAgent.patch(`${RECRUITMENTS}/${recruitmentId}`).send({ title: "수정된 공고" })).status).toBe(200);

      const second = await agent.post(APPLICATIONS).send(applyBody(recruitmentId, frontendPP.id));

      expect(second.status).toBe(201);
      expect(second.body.position.projectPositionId).toBe(frontendPP.id);
      expect(await statusOf(first.body.id)).toBe("REPLACED");
      expect(await statusOf(second.body.id)).toBe("SUBMITTED");
    });

    it("재지원 기회는 공고를 수정할 때마다 한 번씩 생긴다", async () => {
      const { leaderAgent, backendPP, recruitmentId } = await setupRecruitment();
      const { agent } = await loginAs("applicant");
      const edit = (title: string) => leaderAgent.patch(`${RECRUITMENTS}/${recruitmentId}`).send({ title });

      await agent.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id));
      await edit("1차 수정");
      expect((await agent.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id))).status).toBe(201);
      expect((await agent.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id))).status).toBe(409);
      await edit("2차 수정");
      expect((await agent.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id))).status).toBe(201);

      const statuses = await prisma.application.findMany({ orderBy: { createdAt: "asc" }, select: { status: true } });
      expect(statuses.map((a) => a.status)).toEqual(["REPLACED", "REPLACED", "SUBMITTED"]);
    });
  });

  describe("실패", () => {
    it("로그인하지 않으면 401", async () => {
      const { backendPP, recruitmentId } = await setupRecruitment();

      const res = await request(app).post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id));

      expect(res.status).toBe(401);
    });

    it.each([
      ["자기소개가 공백뿐", { introduction: "   " }],
      ["자기소개가 2000자 초과", { introduction: "가".repeat(2001) }],
      ["링크가 6개", { portfolioLinks: Array.from({ length: 6 }, (_, i) => `https://example.com/${i}`) }],
      ["링크가 http(s)가 아님", { portfolioLinks: ["ftp://example.com/file"] }],
      ["링크가 javascript:", { portfolioLinks: ["javascript:alert(1)"] }],
      ["링크가 주소 형식이 아님", { portfolioLinks: ["github.com/me"] }],
      ["같은 링크 중복", { portfolioLinks: ["https://example.com", "https://example.com"] }],
    ])("%s이면 400", async (_name, extra) => {
      const { backendPP, recruitmentId } = await setupRecruitment();
      const { agent } = await loginAs("applicant");

      const res = await agent.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id, extra));

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("invalid request");
    });

    it("없는 공고는 404", async () => {
      const { backendPP } = await setupRecruitment();
      const { agent } = await loginAs("applicant");

      const res = await agent.post(APPLICATIONS).send(applyBody(randomUUID(), backendPP.id));

      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: "공고를 찾을 수 없습니다" });
    });

    it("삭제된 공고는 404", async () => {
      const { leaderAgent, backendPP, recruitmentId } = await setupRecruitment();
      await leaderAgent.delete(`${RECRUITMENTS}/${recruitmentId}`);
      const { agent } = await loginAs("applicant");

      const res = await agent.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id));

      expect(res.status).toBe(404);
    });

    it("마감된 공고는 409", async () => {
      const { backendPP, recruitmentId } = await setupRecruitment();
      await prisma.recruitment.update({ where: { id: recruitmentId }, data: { closedAt: new Date() } });
      const { agent } = await loginAs("applicant");

      const res = await agent.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id));

      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: "마감된 공고에는 지원할 수 없습니다" });
    });

    it("팀장은 자기 공고에 지원할 수 없다(403)", async () => {
      const { leaderAgent, backendPP, recruitmentId } = await setupRecruitment();

      const res = await leaderAgent.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id));

      expect(res.status).toBe(403);
      expect(res.body).toEqual({ error: "프로젝트 팀원은 지원할 수 없습니다" });
    });

    it("프로젝트 팀원은 403, 나간 팀원은 지원할 수 있다", async () => {
      const { project, backendPP, recruitmentId } = await setupRecruitment();
      const { agent: member, user: memberUser } = await loginAs("member");
      const { agent: left, user: leftUser } = await loginAs("left");
      await prisma.projectMember.createMany({
        data: [
          { projectId: project.id, userId: memberUser.id, role: "MEMBER", projectPositionId: backendPP.id },
          { projectId: project.id, userId: leftUser.id, role: "MEMBER", projectPositionId: backendPP.id, leftAt: new Date() },
        ],
      });

      expect((await member.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id))).status).toBe(403);
      expect((await left.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id))).status).toBe(201);
    });

    it("공고에서 모집하지 않는 포지션이면 400", async () => {
      const { leaderAgent, frontendPP, backendPP, recruitmentId } = await setupRecruitment();
      await leaderAgent
        .patch(`${RECRUITMENTS}/${recruitmentId}`)
        .send({ positions: [{ projectPositionId: backendPP.id, count: 1 }] });
      const { agent } = await loginAs("applicant");

      const res = await agent.post(APPLICATIONS).send(applyBody(recruitmentId, frontendPP.id));

      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: "공고에서 모집하지 않는 포지션입니다" });
    });

    it("이미 지원했으면 409이고 지원서는 하나다", async () => {
      const { backendPP, frontendPP, recruitmentId } = await setupRecruitment();
      const { agent } = await loginAs("applicant");
      await agent.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id));

      const res = await agent.post(APPLICATIONS).send(applyBody(recruitmentId, frontendPP.id));

      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: "이미 지원한 공고입니다" });
      expect(await prisma.application.count()).toBe(1);
    });

    it("공고 수정 뒤에 처음 지원한 사람은 다시 지원할 수 없다(409)", async () => {
      const { leaderAgent, backendPP, recruitmentId } = await setupRecruitment();
      await leaderAgent.patch(`${RECRUITMENTS}/${recruitmentId}`).send({ title: "수정" });
      const { agent } = await loginAs("applicant");
      await agent.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id));

      const res = await agent.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id));

      expect(res.status).toBe(409);
    });

    it("동시에 두 번 제출해도 제출 상태 지원서는 하나다", async () => {
      const { backendPP, recruitmentId } = await setupRecruitment();
      const { agent } = await loginAs("applicant");

      const results = await Promise.all([
        agent.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id)),
        agent.post(APPLICATIONS).send(applyBody(recruitmentId, backendPP.id)),
      ]);

      expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
      expect(await prisma.application.count({ where: { status: "SUBMITTED" } })).toBe(1);
    });
  });
});
