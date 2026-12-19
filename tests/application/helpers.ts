import bcrypt from "bcrypt";
import request from "supertest";
import { expect } from "vitest";
import { app } from "../../src/app.js";
import { prisma } from "../../src/lib/db.js";

export const APPLICATIONS = "/applications";
export const RECRUITMENTS = "/recruitments";
const PASSWORD = "password1";

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

export const truncateAll = () =>
  prisma.$executeRawUnsafe(
    'TRUNCATE TABLE "notifications", "applications", "recruitment_positions", "recruitments", "project_members", "project_positions", "project_tech_stacks", "projects", "tech_stacks", "positions", "users" RESTART IDENTITY CASCADE',
  );

// 사용자를 만들고 로그인한 agent(세션 쿠키 유지)를 돌려준다
export const loginAs = async (nickname: string) => {
  const user = await prisma.user.create({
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
  const agent = request.agent(app);
  const res = await agent.post("/users/login").send({ email: user.email, password: PASSWORD });
  expect(res.status).toBe(200);
  return { agent, user };
};

/**
 * 팀장(로그인), 포지션 백엔드(정원 3)·Frontend(정원 2)를 가진 프로젝트와
 * 그 프로젝트의 열린 공고(백엔드 2명·Frontend 1명). 공고는 등록 API로 만든다
 */
export const setupRecruitment = async () => {
  const { agent: leaderAgent, user: leader } = await loginAs("leader");
  const backend = await prisma.position.create({ data: { name: "백엔드" } });
  const frontend = await prisma.position.create({ data: { name: "Frontend" } });
  const project = await prisma.project.create({
    data: {
      leaderId: leader.id,
      name: "MOP",
      duration: 3,
      meetingType: "ONLINE",
      purpose: "PORTFOLIO",
      positions: {
        create: [
          { positionId: backend.id, capacity: 3 },
          { positionId: frontend.id, capacity: 2 },
        ],
      },
      members: { create: { userId: leader.id, role: "LEADER" } },
    },
  });
  const backendPP = await prisma.projectPosition.findFirstOrThrow({ where: { projectId: project.id, positionId: backend.id } });
  const frontendPP = await prisma.projectPosition.findFirstOrThrow({ where: { projectId: project.id, positionId: frontend.id } });
  const created = await leaderAgent.post(RECRUITMENTS).send({
    projectId: project.id,
    title: "팀원 모집",
    description: "본문",
    positions: [
      { projectPositionId: backendPP.id, count: 2 },
      { projectPositionId: frontendPP.id, count: 1 },
    ],
  });
  expect(created.status).toBe(201);
  const recruitmentId: string = created.body.id;
  return { leaderAgent, leader, project, backendPP, frontendPP, recruitmentId };
};

export const applyBody = (recruitmentId: string, projectPositionId: string, extra: Record<string, unknown> = {}) => ({
  recruitmentId,
  projectPositionId,
  introduction: "안녕하세요, 백엔드 개발자입니다.",
  ...extra,
});
