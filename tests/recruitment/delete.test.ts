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

/** 팀장과 포지션 백엔드(정원 3)를 가진 프로젝트와 그 프로젝트의 공고 */
const setup = async (options: { closedAt?: Date } = {}) => {
  const { agent, user: leader } = await loginAs("leader");
  const backend = await position("백엔드");
  const project = await seedProject(leader.id, { positions: [{ position: backend, capacity: 3 }] });
  const backendPP = await projectPosition(project.id, backend.id);
  const recruitment = await seedRecruitment(project.id, [{ projectPositionId: backendPP.id, count: 2 }], options);
  return { agent, leader, project, backendPP, recruitment };
};

const url = (id: string) => `${RECRUITMENTS}/${id}`;

describe("DELETE /recruitments/:id 공고 삭제", () => {
  describe("성공", () => {
    it("204이고 데이터는 남긴 채 deletedAt을 기록하며, 이후 상세·목록에서 보이지 않는다", async () => {
      const { agent, recruitment } = await setup();

      const res = await agent.delete(url(recruitment.id));

      expect(res.status).toBe(204);
      const stored = await prisma.recruitment.findUniqueOrThrow({ where: { id: recruitment.id } });
      expect(stored.deletedAt).not.toBeNull();
      expect((await request(app).get(url(recruitment.id))).status).toBe(404);
      expect((await request(app).get(RECRUITMENTS)).body.total).toBe(0);
    });

    it("마감된 공고도 삭제할 수 있다", async () => {
      const { agent, recruitment } = await setup({ closedAt: new Date() });

      const res = await agent.delete(url(recruitment.id));

      expect(res.status).toBe(204);
    });

    it("삭제하면 그 프로젝트에 새 공고를 열 수 있다", async () => {
      const { agent, project, backendPP, recruitment } = await setup();

      await agent.delete(url(recruitment.id));
      const res = await agent.post(RECRUITMENTS).send({
        projectId: project.id,
        title: "새 공고",
        description: "본문",
        positions: [{ projectPositionId: backendPP.id, count: 1 }],
      });

      expect(res.status).toBe(201);
      // 삭제된 공고는 마감 처리되지 않고 삭제 상태 그대로
      const stored = await prisma.recruitment.findUniqueOrThrow({ where: { id: recruitment.id } });
      expect(stored.closedAt).toBeNull();
    });
  });

  describe("실패", () => {
    it("로그인하지 않으면 401", async () => {
      const { recruitment } = await setup();

      const res = await request(app).delete(url(recruitment.id));

      expect(res.status).toBe(401);
    });

    it("id가 UUID가 아니면 400", async () => {
      const { agent } = await setup();

      const res = await agent.delete(url("not-uuid"));

      expect(res.status).toBe(400);
    });

    it("없는 공고는 404", async () => {
      const { agent } = await setup();

      const res = await agent.delete(url(randomUUID()));

      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: "공고를 찾을 수 없습니다" });
    });

    it("이미 삭제된 공고는 404", async () => {
      const { agent, recruitment } = await setup();
      await agent.delete(url(recruitment.id));

      const res = await agent.delete(url(recruitment.id));

      expect(res.status).toBe(404);
    });

    it("팀장이 아니면 403이고 공고는 그대로다", async () => {
      const { recruitment } = await setup();
      const { agent: other } = await loginAs("other");

      const res = await other.delete(url(recruitment.id));

      expect(res.status).toBe(403);
      expect(res.body).toEqual({ error: "프로젝트 팀장만 공고를 삭제할 수 있습니다" });
      const stored = await prisma.recruitment.findUniqueOrThrow({ where: { id: recruitment.id } });
      expect(stored.deletedAt).toBeNull();
    });
  });
});
