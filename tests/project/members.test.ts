import { randomUUID } from "node:crypto";
import bcrypt from "bcrypt";
import request from "supertest";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { app } from "../../src/app.js";
import { prisma } from "../../src/lib/db.js";

const PASSWORD = "password1";
const members = (projectId: string) => `/projects/${projectId}/members`;

beforeEach(async () => {
  await prisma.$executeRawUnsafe(
    'TRUNCATE TABLE "project_members", "project_positions", "project_tech_stacks", "projects", "positions", "users" RESTART IDENTITY CASCADE',
  );
});

afterAll(async () => {
  await prisma.$disconnect();
});

const loginAs = async (nickname: string) => {
  const user = await prisma.user.create({
    data: { email: `${nickname}@example.com`, nickname, passwordHash: await bcrypt.hash(PASSWORD, 4) },
  });
  const agent = request.agent(app);
  const res = await agent.post("/users/login").send({ email: user.email, password: PASSWORD });
  expect(res.status).toBe(200);
  return { agent, user };
};

// 팀장, 백엔드 포지션, 팀원 2명(하나는 나간 팀원)을 가진 프로젝트
const setup = async () => {
  const leader = await loginAs("leader");
  const member = await loginAs("member");
  const left = await loginAs("left");
  const backend = await prisma.position.create({ data: { name: "백엔드" } });
  const project = await prisma.project.create({
    data: {
      leaderId: leader.user.id,
      name: "MOP",
      duration: 3,
      meetingType: "ONLINE",
      purpose: "PORTFOLIO",
      positions: { create: { positionId: backend.id, capacity: 3 } },
    },
    select: { id: true, positions: { select: { id: true } } },
  });
  const pp = project.positions[0];
  if (!pp) throw new Error("포지션이 없습니다");
  // 팀원이 팀장보다 먼저 합류한 것처럼 저장해도 팀장이 맨 앞에 온다
  await prisma.projectMember.create({
    data: { projectId: project.id, userId: member.user.id, projectPositionId: pp.id, role: "MEMBER", joinedAt: new Date("2026-01-01T00:00:00Z") },
  });
  await prisma.projectMember.create({ data: { projectId: project.id, userId: leader.user.id, role: "LEADER" } });
  await prisma.projectMember.create({
    data: { projectId: project.id, userId: left.user.id, projectPositionId: pp.id, role: "MEMBER", leftAt: new Date() },
  });
  return { leader, member, left, projectId: project.id, ppId: pp.id };
};

describe("GET /projects/:id/members 팀원 목록", () => {
  it("현재 팀원을 팀장 먼저, 그다음 합류 순으로 응답한다(나간 팀원 제외)", async () => {
    const { leader, member, projectId, ppId } = await setup();

    const res = await member.agent.get(members(projectId));

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      items: [
        { id: leader.user.id, nickname: "leader", deleted: false, role: "LEADER", position: null, joinedAt: expect.any(String) },
        {
          id: member.user.id,
          nickname: "member",
          deleted: false,
          role: "MEMBER",
          position: { projectPositionId: ppId, name: "백엔드" },
          joinedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    });
  });

  it("로그인하지 않으면 401, 팀원이 아니면(나간 팀원 포함) 403, 없거나 삭제된 프로젝트면 404", async () => {
    const { left, leader, projectId } = await setup();
    const outsider = await loginAs("outsider");

    const anon = await request(app).get(members(projectId));
    const forbidden = await outsider.agent.get(members(projectId));
    const leftRes = await left.agent.get(members(projectId));
    const missing = await leader.agent.get(members(randomUUID()));
    await prisma.project.update({ where: { id: projectId }, data: { deletedAt: new Date() } });
    const deleted = await leader.agent.get(members(projectId));

    expect([anon.status, forbidden.status, leftRes.status, missing.status, deleted.status]).toEqual([401, 403, 403, 404, 404]);
    expect(forbidden.body).toEqual({ error: "프로젝트 팀원만 볼 수 있습니다" });
  });
});
