import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/db.js";
import { type ProfileGap, loginAs, truncateAll } from "./helpers.js";

const PROFILE_REQUIRED = { error: "프로필을 먼저 등록해 주세요" };
const GAPS: [string, ProfileGap][] = [
  ["한 줄 소개가 없으면", "introduction"],
  ["링크가 없으면", "links"],
  ["관심 포지션이 없으면", "positions"],
  ["기술 스택이 없으면", "techStacks"],
];

beforeEach(async () => {
  await truncateAll();
});

afterAll(async () => {
  await prisma.$disconnect();
});

// 프로젝트 만들기 요청 본문(포지션 백엔드 정원 2)
const projectBody = async () => {
  const backend = await prisma.position.create({ data: { name: "백엔드" } });
  return {
    body: { name: "MOP", duration: 3, meetingType: "ONLINE", purpose: "PORTFOLIO", techStackIds: [], positions: [{ positionId: backend.id, capacity: 2 }] },
    backend,
  };
};

describe("프로필을 모두 채워야 새 행동을 할 수 있다", () => {
  describe("POST /projects 프로젝트 만들기", () => {
    it.each(GAPS)("%s 403이고 프로젝트가 저장되지 않는다", async (_name, gap) => {
      const { agent } = await loginAs("leader", gap);
      const { body } = await projectBody();

      const res = await agent.post("/projects").send(body);

      expect(res.status).toBe(403);
      expect(res.body).toEqual(PROFILE_REQUIRED);
      expect(await prisma.project.count()).toBe(0);
    });

    it("프로필을 모두 채웠으면 201", async () => {
      const { agent } = await loginAs("leader");
      const { body } = await projectBody();

      const res = await agent.post("/projects").send(body);

      expect(res.status).toBe(201);
      expect(await prisma.project.count()).toBe(1);
    });
  });

  describe("POST /recruitments 공고 등록", () => {
    // 프로필을 채운 팀장이 프로젝트를 만든 뒤, 팀장의 프로필에서 한 항목을 비운다
    const setup = async (gap?: ProfileGap) => {
      const { agent, user } = await loginAs("leader");
      const { body } = await projectBody();
      const project = await agent.post("/projects").send(body);
      expect(project.status).toBe(201);
      if (gap === "introduction") await prisma.user.update({ where: { id: user.id }, data: { introduction: null } });
      if (gap === "links") await prisma.user.update({ where: { id: user.id }, data: { links: [] } });
      if (gap === "positions") await prisma.userPosition.deleteMany({ where: { userId: user.id } });
      if (gap === "techStacks") await prisma.userTechStack.deleteMany({ where: { userId: user.id } });
      const recruitmentBody = {
        projectId: project.body.id,
        title: "팀원 모집",
        description: "본문",
        positions: [{ projectPositionId: project.body.positions[0].id, count: 1 }],
      };
      return { agent, recruitmentBody };
    };

    it.each(GAPS)("%s 403이고 공고가 저장되지 않는다", async (_name, gap) => {
      const { agent, recruitmentBody } = await setup(gap);

      const res = await agent.post("/recruitments").send(recruitmentBody);

      expect(res.status).toBe(403);
      expect(res.body).toEqual(PROFILE_REQUIRED);
      expect(await prisma.recruitment.count()).toBe(0);
    });

    it("팀장이 아니면 프로필보다 팀장 여부를 먼저 알려 준다(403 팀장만)", async () => {
      const { recruitmentBody } = await setup();
      const { agent: other } = await loginAs("other", "links");

      const res = await other.post("/recruitments").send(recruitmentBody);

      expect(res.status).toBe(403);
      expect(res.body).toEqual({ error: "프로젝트 팀장만 공고를 등록할 수 있습니다" });
    });

    it("프로필을 모두 채웠으면 201", async () => {
      const { agent, recruitmentBody } = await setup();

      const res = await agent.post("/recruitments").send(recruitmentBody);

      expect(res.status).toBe(201);
    });
  });

  describe("POST /applications 공고 지원", () => {
    const setup = async () => {
      const { agent } = await loginAs("leader");
      const { body } = await projectBody();
      const project = await agent.post("/projects").send(body);
      const projectPositionId: string = project.body.positions[0].id;
      const recruitment = await agent.post("/recruitments").send({
        projectId: project.body.id,
        title: "팀원 모집",
        description: "본문",
        positions: [{ projectPositionId, count: 1 }],
      });
      expect(recruitment.status).toBe(201);
      return { applyBody: { recruitmentId: recruitment.body.id, projectPositionId, introduction: "지원합니다" } };
    };

    it.each(GAPS)("%s 403이고 지원서가 저장되지 않는다", async (_name, gap) => {
      const { applyBody } = await setup();
      const { agent } = await loginAs("applicant", gap);

      const res = await agent.post("/applications").send(applyBody);

      expect(res.status).toBe(403);
      expect(res.body).toEqual(PROFILE_REQUIRED);
      expect(await prisma.application.count()).toBe(0);
    });

    it("프로필을 모두 채웠으면 201", async () => {
      const { applyBody } = await setup();
      const { agent } = await loginAs("applicant");

      const res = await agent.post("/applications").send(applyBody);

      expect(res.status).toBe(201);
    });
  });
});
