import bcrypt from "bcrypt";
import request from "supertest";
import { expect } from "vitest";
import { app } from "../../src/app.js";
import { prisma } from "../../src/lib/db.js";

const PASSWORD = "password1";

export const removeUrl = (projectId: string, userId: string) => `/projects/${projectId}/members/${userId}/remove`;

export const truncateAll = () =>
  prisma.$executeRawUnsafe(
    'TRUNCATE TABLE "notifications", "applications", "recruitment_positions", "recruitments", "project_members", "project_positions", "project_tech_stacks", "projects", "user_tech_stacks", "user_positions", "tech_stacks", "positions", "users" RESTART IDENTITY CASCADE',
  );

// 프로필을 모두 채운 사용자를 만들고 로그인한 agent(세션 쿠키 유지)를 돌려준다
export const loginAs = async (nickname: string) => {
  const user = await prisma.user.create({
    data: {
      email: `${nickname}@example.com`,
      nickname,
      passwordHash: await bcrypt.hash(PASSWORD, 4),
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
 * 팀장과, 공고(백엔드 1명)에 지원해 합류한 팀원 member가 있는 프로젝트.
 * 백엔드 정원은 2명이고 member가 한 자리를 차지한다. 공고는 마감된 상태다
 */
export const setupTeam = async () => {
  const leader = await loginAs("leader");
  const member = await loginAs("member");
  const backend = await prisma.position.create({ data: { name: "백엔드" } });
  const project = await prisma.project.create({
    data: {
      leaderId: leader.user.id,
      name: "MOP",
      duration: 3,
      meetingType: "ONLINE",
      purpose: "PORTFOLIO",
      positions: { create: { positionId: backend.id, capacity: 2 } },
      members: { create: { userId: leader.user.id, role: "LEADER" } },
    },
    select: { id: true, positions: { select: { id: true } } },
  });
  const pp = project.positions[0];
  if (!pp) throw new Error("포지션이 없습니다");
  const recruitment = await prisma.recruitment.create({
    data: {
      projectId: project.id,
      title: "팀원 모집",
      description: "본문",
      closedAt: new Date(),
      positions: { create: { projectPositionId: pp.id, count: 1 } },
    },
  });
  const application = await prisma.application.create({
    data: {
      recruitmentId: recruitment.id,
      projectPositionId: pp.id,
      applicantId: member.user.id,
      introduction: "지원합니다",
      status: "ACCEPTED",
      acceptedAt: new Date(),
    },
  });
  await prisma.projectMember.create({
    data: { projectId: project.id, userId: member.user.id, projectPositionId: pp.id, role: "MEMBER" },
  });
  return { leader, member, projectId: project.id, ppId: pp.id, recruitmentId: recruitment.id, applicationId: application.id };
};

// 팀장이 새 공고(백엔드 count명)를 등록 API로 연다
export const openRecruitment = async (
  leaderAgent: ReturnType<typeof request.agent>,
  projectId: string,
  ppId: string,
  count = 1,
) => {
  const res = await leaderAgent.post("/recruitments").send({
    projectId,
    title: "추가 모집",
    description: "본문",
    positions: [{ projectPositionId: ppId, count }],
  });
  return res;
};
