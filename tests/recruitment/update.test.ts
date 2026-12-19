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

// 사용자를 만들고 로그인한 agent(세션 쿠키 유지)를 돌려준다
const loginAs = async (nickname: string) => {
  const user = await seedUser(nickname);
  const agent = request.agent(app);
  const res = await agent.post(LOGIN).send({ email: user.email, password: PASSWORD });
  expect(res.status).toBe(200);
  return { agent, user };
};

const position = (name: string) => prisma.position.create({ data: { name } });

/**
 * 생성 기능을 거친 것처럼 저장소에 프로젝트를 직접 넣는다:
 * 프로젝트, 프로젝트 포지션, 포지션 없는 팀장 기록
 */
const seedProject = (
  leaderId: string,
  options: { name?: string; positions?: { position: Tag; capacity: number }[]; deletedAt?: Date } = {},
) =>
  prisma.project.create({
    data: {
      leaderId,
      name: options.name ?? "MOP",
      description: null,
      duration: 3,
      meetingType: "OFFLINE",
      purpose: "CONTEST",
      deletedAt: options.deletedAt ?? null,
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
  options: { title?: string; bumpedAt?: Date; closedAt?: Date; deletedAt?: Date } = {},
) =>
  prisma.recruitment.create({
    data: {
      projectId,
      title: options.title ?? "백엔드 팀원 모집합니다",
      description: "공고 본문",
      ...(options.bumpedAt ? { bumpedAt: options.bumpedAt } : {}),
      closedAt: options.closedAt ?? null,
      deletedAt: options.deletedAt ?? null,
      positions: { create: positions },
    },
  });

beforeEach(async () => {
  await prisma.$executeRawUnsafe(
    'TRUNCATE TABLE "recruitment_positions", "recruitments", "project_members", "project_positions", "project_tech_stacks", "projects", "tech_stacks", "positions", "users" RESTART IDENTITY CASCADE',
  );
});

afterAll(async () => {
  await prisma.$disconnect();
});

/** 팀장과 포지션 백엔드(정원 3)·Frontend(정원 2)를 가진 프로젝트와 그 프로젝트의 열린 공고 */
const setup = async (options: { closedAt?: Date; deletedAt?: Date } = {}) => {
  const { agent, user: leader } = await loginAs("leader");
  const backend = await position("백엔드");
  const frontend = await position("Frontend");
  const project = await seedProject(leader.id, {
    positions: [
      { position: backend, capacity: 3 },
      { position: frontend, capacity: 2 },
    ],
  });
  const backendPP = await projectPosition(project.id, backend.id);
  const frontendPP = await projectPosition(project.id, frontend.id);
  const recruitment = await seedRecruitment(project.id, [{ projectPositionId: backendPP.id, count: 2 }], options);
  return { agent, leader, project, backendPP, frontendPP, recruitment };
};

const url = (id: string) => `${RECRUITMENTS}/${id}`;

describe("PATCH /recruitments/:id 공고 수정", () => {
  describe("성공", () => {
    it("제목·본문·모집 포지션을 바꾸고 상세 형태로 응답한다. 조회 수는 그대로, updatedAt은 바뀐다", async () => {
      const { agent, backendPP, frontendPP, recruitment } = await setup();

      const res = await agent.patch(url(recruitment.id)).send({
        title: "  수정된 제목 ",
        description: "수정된 본문\n둘째 줄",
        positions: [
          { projectPositionId: frontendPP.id, count: 2 },
          { projectPositionId: backendPP.id, count: 3 },
        ],
      });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        id: recruitment.id,
        title: "수정된 제목",
        description: "수정된 본문\n둘째 줄",
        viewCount: 0,
        closedAt: null,
        positions: [
          { projectPositionId: frontendPP.id, name: "Frontend", count: 2 },
          { projectPositionId: backendPP.id, name: "백엔드", count: 3 },
        ],
      });
      expect(new Date(res.body.updatedAt).getTime()).toBeGreaterThan(recruitment.updatedAt.getTime());
    });

    it("보낸 필드만 바꾼다", async () => {
      const { agent, backendPP, recruitment } = await setup();

      const res = await agent.patch(url(recruitment.id)).send({ title: "제목만" });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        title: "제목만",
        description: "공고 본문",
        positions: [{ projectPositionId: backendPP.id, count: 2 }],
      });
    });

    it("모집 인원 상한은 정원 − 현재 팀원 수다", async () => {
      const { agent, project, backendPP, recruitment } = await setup();
      const member = await seedUser("member");
      await prisma.projectMember.create({
        data: { projectId: project.id, userId: member.id, role: "MEMBER", projectPositionId: backendPP.id },
      });

      const ok = await agent
        .patch(url(recruitment.id))
        .send({ positions: [{ projectPositionId: backendPP.id, count: 2 }] });
      const over = await agent
        .patch(url(recruitment.id))
        .send({ positions: [{ projectPositionId: backendPP.id, count: 3 }] });

      expect(ok.status).toBe(200);
      expect(over.status).toBe(400);
      expect(over.body).toEqual({ error: "모집 인원이 남은 자리보다 많습니다" });
    });
  });

  describe("실패", () => {
    it("로그인하지 않으면 401", async () => {
      const { recruitment } = await setup();

      const res = await request(app).patch(url(recruitment.id)).send({ title: "x" });

      expect(res.status).toBe(401);
    });

    it("수정할 항목이 없으면 400", async () => {
      const { agent, recruitment } = await setup();

      const res = await agent.patch(url(recruitment.id)).send({});

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("invalid request");
    });

    it("제목이 100자를 넘으면 400", async () => {
      const { agent, recruitment } = await setup();

      const res = await agent.patch(url(recruitment.id)).send({ title: "가".repeat(101) });

      expect(res.status).toBe(400);
    });

    it("없는 공고는 404", async () => {
      const { agent } = await setup();

      const res = await agent.patch(url(randomUUID())).send({ title: "x" });

      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: "공고를 찾을 수 없습니다" });
    });

    it("삭제된 공고는 404", async () => {
      const { agent, recruitment } = await setup();
      await prisma.recruitment.update({ where: { id: recruitment.id }, data: { deletedAt: new Date() } });

      const res = await agent.patch(url(recruitment.id)).send({ title: "x" });

      expect(res.status).toBe(404);
    });

    it("팀장이 아니면 403", async () => {
      const { recruitment } = await setup();
      const { agent: other } = await loginAs("other");

      const res = await other.patch(url(recruitment.id)).send({ title: "x" });

      expect(res.status).toBe(403);
      expect(res.body).toEqual({ error: "프로젝트 팀장만 공고를 수정할 수 있습니다" });
    });

    it("마감된 공고는 409", async () => {
      const { agent, recruitment } = await setup({ closedAt: new Date() });

      const res = await agent.patch(url(recruitment.id)).send({ title: "x" });

      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: "마감된 공고는 수정할 수 없습니다" });
    });

    it("프로젝트에 없는 포지션이면 400이고 기존 모집 포지션은 그대로다", async () => {
      const { agent, backendPP, recruitment } = await setup();

      const res = await agent
        .patch(url(recruitment.id))
        .send({ positions: [{ projectPositionId: randomUUID(), count: 1 }] });

      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: "프로젝트에 없는 포지션이 있습니다" });
      const positions = await prisma.recruitmentPosition.findMany({ where: { recruitmentId: recruitment.id } });
      expect(positions).toEqual([expect.objectContaining({ projectPositionId: backendPP.id, count: 2 })]);
    });

    it("같은 포지션을 두 번 고르면 400", async () => {
      const { agent, backendPP, recruitment } = await setup();

      const res = await agent.patch(url(recruitment.id)).send({
        positions: [
          { projectPositionId: backendPP.id, count: 1 },
          { projectPositionId: backendPP.id, count: 1 },
        ],
      });

      expect(res.status).toBe(400);
    });
  });
});
