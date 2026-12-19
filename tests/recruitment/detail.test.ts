import { randomUUID } from "node:crypto";
import bcrypt from "bcrypt";
import request from "supertest";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { app } from "../../src/app.js";
import { prisma } from "../../src/lib/db.js";

const LOGIN = "/users/login";
const RECRUITMENTS = "/recruitments";

const PASSWORD = "password1";

type Tag = { id: string; name: string };

const seedUser = async (nickname: string) =>
  prisma.user.create({
    data: {
      email: `${nickname}@example.com`,
      nickname,
      passwordHash: await bcrypt.hash(PASSWORD, 4),
      // 프로필을 모두 채운 사용자(프로젝트 만들기·공고 등록·지원은 프로필 완성이 필요하다)
      introduction: "안녕하세요",
      links: [`https://example.com/${nickname}`],
      positions: { create: { position: { create: { name: `프로필 포지션 ${nickname}` } } } },
      techStacks: { create: { techStack: { create: { name: `프로필 기술 ${nickname}` } } } },
    },
  });

const techStack = (name: string) => prisma.techStack.create({ data: { name } });
const position = (name: string) => prisma.position.create({ data: { name } });

/**
 * 생성 기능을 거친 것처럼 저장소에 프로젝트를 직접 넣는다:
 * 프로젝트, 프로젝트 포지션, 기술 스택 연결, 포지션 없는 팀장 기록
 */
const seedProject = (
  leaderId: string,
  options: { techStacks?: Tag[]; positions?: { position: Tag; capacity: number }[] } = {},
) =>
  prisma.project.create({
    data: {
      leaderId,
      name: "MOP",
      description: null,
      duration: 3,
      meetingType: "OFFLINE",
      purpose: "CONTEST",
      techStacks: { create: (options.techStacks ?? []).map((t) => ({ techStackId: t.id })) },
      positions: {
        create: (options.positions ?? []).map((p) => ({ positionId: p.position.id, capacity: p.capacity })),
      },
      members: { create: { userId: leaderId, role: "LEADER" } },
    },
  });

const projectPosition = (projectId: string, positionId: string) =>
  prisma.projectPosition.findFirstOrThrow({ where: { projectId, positionId } });

// 등록 기능을 거친 것처럼 공고를 저장소에 직접 넣는다
const seedRecruitment = (
  projectId: string,
  positions: { projectPositionId: string; count: number }[],
  options: { closedAt?: Date; deletedAt?: Date } = {},
) =>
  prisma.recruitment.create({
    data: {
      projectId,
      title: "백엔드 팀원 모집합니다",
      description: "공고 본문",
      closedAt: options.closedAt ?? null,
      deletedAt: options.deletedAt ?? null,
      positions: { create: positions },
    },
  });

/** 팀장, 기술 스택 2개, 포지션 백엔드·Frontend를 가진 프로젝트와 그 프로젝트의 공고 */
const setup = async (options: { closedAt?: Date; deletedAt?: Date } = {}) => {
  const leader = await seedUser("leader");
  const backend = await position("백엔드");
  const frontend = await position("Frontend");
  const react = await techStack("react");
  const node = await techStack("Node.js");
  const project = await seedProject(leader.id, {
    techStacks: [react, node],
    positions: [
      { position: backend, capacity: 3 },
      { position: frontend, capacity: 2 },
    ],
  });
  const backendPP = await projectPosition(project.id, backend.id);
  const frontendPP = await projectPosition(project.id, frontend.id);
  const recruitment = await seedRecruitment(
    project.id,
    [
      { projectPositionId: backendPP.id, count: 2 },
      { projectPositionId: frontendPP.id, count: 1 },
    ],
    options,
  );
  return { leader, project, react, node, backendPP, frontendPP, recruitment };
};

const viewCountOf = async (id: string) => (await prisma.recruitment.findUniqueOrThrow({ where: { id } })).viewCount;

beforeEach(async () => {
  await prisma.$executeRawUnsafe(
    'TRUNCATE TABLE "recruitment_positions", "recruitments", "project_members", "project_positions", "project_tech_stacks", "projects", "tech_stacks", "positions", "users" RESTART IDENTITY CASCADE',
  );
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe("GET /recruitments/:id 공고 상세 조회", () => {
  describe("성공", () => {
    it("로그인하지 않아도 200이고 프로젝트·팀장·기술 스택·포지션(마스터 포지션 이름)을 대소문자 무시 이름순으로 응답하며 조회 수는 1이 된다", async () => {
      const { leader, project, react, node, backendPP, frontendPP, recruitment } = await setup();

      const res = await request(app).get(`${RECRUITMENTS}/${recruitment.id}`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        id: recruitment.id,
        title: "백엔드 팀원 모집합니다",
        description: "공고 본문",
        viewCount: 1,
        bumpedAt: recruitment.bumpedAt.toISOString(),
        closedAt: null,
        selectionConfirmedAt: null,
        editedAt: null,
        createdAt: recruitment.createdAt.toISOString(),
        updatedAt: recruitment.updatedAt.toISOString(),
        project: {
          id: project.id,
          name: "MOP",
          description: null,
          duration: 3,
          meetingType: "OFFLINE",
          purpose: "CONTEST",
          leader: { id: leader.id, nickname: "leader" },
          techStacks: [
            { id: node.id, name: "Node.js" },
            { id: react.id, name: "react" },
          ],
        },
        positions: [
          { projectPositionId: frontendPP.id, name: "Frontend", count: 1 },
          { projectPositionId: backendPP.id, name: "백엔드", count: 2 },
        ],
      });
      expect(await viewCountOf(recruitment.id)).toBe(1);
    });

    it("같은 공고를 3번 조회하면 응답 조회 수가 1, 2, 3이고 DB도 3이며 updatedAt은 바뀌지 않는다", async () => {
      const { recruitment } = await setup();

      const counts: number[] = [];
      for (let i = 0; i < 3; i++) {
        const res = await request(app).get(`${RECRUITMENTS}/${recruitment.id}`);
        expect(res.status).toBe(200);
        counts.push(res.body.viewCount);
      }

      expect(counts).toEqual([1, 2, 3]);
      const saved = await prisma.recruitment.findUniqueOrThrow({ where: { id: recruitment.id } });
      expect(saved.viewCount).toBe(3);
      expect(saved.updatedAt).toEqual(recruitment.updatedAt);
    });

    it("팀장 본인이 로그인해서 조회해도 200이고 조회 수가 오른다", async () => {
      const { leader, recruitment } = await setup();
      const agent = request.agent(app);
      const login = await agent.post(LOGIN).send({ email: leader.email, password: PASSWORD });
      expect(login.status).toBe(200);

      const res = await agent.get(`${RECRUITMENTS}/${recruitment.id}`);

      expect(res.status).toBe(200);
      expect(res.body.viewCount).toBe(1);
      expect(await viewCountOf(recruitment.id)).toBe(1);
    });

    it("마감된 공고도 200이고 closedAt이 담긴다", async () => {
      const closedAt = new Date("2026-12-01T00:00:00.000Z");
      const { recruitment } = await setup({ closedAt });

      const res = await request(app).get(`${RECRUITMENTS}/${recruitment.id}`);

      expect(res.status).toBe(200);
      expect(res.body.closedAt).toBe(closedAt.toISOString());
      expect(await viewCountOf(recruitment.id)).toBe(1);
    });

    it("동시에 10번 조회하면 모두 200이고 응답 조회 수는 1~10을 하나씩 가지며 DB 조회 수는 정확히 10이다", async () => {
      const { recruitment } = await setup();

      const responses = await Promise.all(
        Array.from({ length: 10 }, () => request(app).get(`${RECRUITMENTS}/${recruitment.id}`)),
      );

      expect(responses.every((r) => r.status === 200)).toBe(true);
      expect(responses.map((r) => r.body.viewCount).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      expect(await viewCountOf(recruitment.id)).toBe(10);
    });
  });

  describe("404", () => {
    it("삭제된 공고는 404이고 조회 수가 오르지 않는다", async () => {
      const { recruitment } = await setup({ deletedAt: new Date() });

      const res = await request(app).get(`${RECRUITMENTS}/${recruitment.id}`);

      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: "공고를 찾을 수 없습니다" });
      expect(await viewCountOf(recruitment.id)).toBe(0);
    });

    it("없는 공고(형식은 맞는 UUID)는 404이고 다른 공고의 조회 수도 오르지 않는다", async () => {
      const { recruitment } = await setup();

      const res = await request(app).get(`${RECRUITMENTS}/${randomUUID()}`);

      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: "공고를 찾을 수 없습니다" });
      expect(await viewCountOf(recruitment.id)).toBe(0);
    });
  });

  describe("400", () => {
    it("id가 UUID 형식이 아니면 400이고 조회 수가 오르지 않는다", async () => {
      const { recruitment } = await setup();

      const res = await request(app).get(`${RECRUITMENTS}/not-a-uuid`);

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("invalid request");
      expect(await viewCountOf(recruitment.id)).toBe(0);
    });
  });
});
