import bcrypt from "bcrypt";
import request from "supertest";
import { expect } from "vitest";
import { app } from "../../src/app.js";
import { prisma } from "../../src/lib/db.js";

const PASSWORD = "password1";

export const truncateAll = () =>
  prisma.$executeRawUnsafe(
    'TRUNCATE TABLE "chat_reads", "chat_messages", "chat_rooms", "notifications", "applications", "recruitment_positions", "recruitments", "project_members", "project_positions", "project_tech_stacks", "projects", "user_tech_stacks", "user_positions", "tech_stacks", "positions", "users" RESTART IDENTITY CASCADE',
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
 * 팀장이 프로젝트(백엔드 정원 3)를 만들고 공고를 등록 API로 올려 대화방이 생긴 상태.
 * 팀장은 프로젝트를 만든 시각에 합류한다
 */
export const setupRoom = async () => {
  const leader = await loginAs("leader");
  const backend = await prisma.position.create({ data: { name: "백엔드" } });
  const project = await prisma.project.create({
    data: {
      leaderId: leader.user.id,
      name: "MOP",
      duration: 3,
      meetingType: "ONLINE",
      purpose: "PORTFOLIO",
      positions: { create: { positionId: backend.id, capacity: 3 } },
      members: { create: { userId: leader.user.id, role: "LEADER", joinedAt: new Date("2026-01-01T00:00:00Z") } },
    },
    select: { id: true, positions: { select: { id: true } } },
  });
  const pp = project.positions[0];
  if (!pp) throw new Error("포지션이 없습니다");
  const created = await leader.agent.post("/recruitments").send({
    projectId: project.id,
    title: "팀원 모집",
    description: "본문",
    positions: [{ projectPositionId: pp.id, count: 2 }],
  });
  expect(created.status).toBe(201);
  const room = await prisma.chatRoom.findUniqueOrThrow({ where: { projectId: project.id } });
  return { leader, projectId: project.id, ppId: pp.id, recruitmentId: String(created.body.id), roomId: room.id };
};

// 팀원으로 바로 합류시킨다(joinedAt을 정할 수 있다)
export const addMember = async (projectId: string, ppId: string, nickname: string, joinedAt = new Date()) => {
  const member = await loginAs(nickname);
  await prisma.projectMember.create({
    data: { projectId, userId: member.user.id, projectPositionId: ppId, role: "MEMBER", joinedAt },
  });
  return member;
};

// 대화방에 메시지를 바로 저장한다(시각을 정할 수 있다)
export const seedMessage = (roomId: string, senderId: string | null, content: string, createdAt: Date) =>
  prisma.chatMessage.create({ data: { roomId, senderId, type: senderId ? "TEXT" : "SYSTEM", content, createdAt } });
