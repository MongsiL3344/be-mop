import bcrypt from "bcrypt";
import request from "supertest";
import { expect } from "vitest";
import { app } from "../../src/app.js";
import { prisma } from "../../src/lib/db.js";

const PASSWORD = "password1";

export const truncateAll = () =>
  prisma.$executeRawUnsafe(
    'TRUNCATE TABLE "notifications", "applications", "recruitment_positions", "recruitments", "project_members", "project_positions", "project_tech_stacks", "projects", "user_tech_stacks", "user_positions", "tech_stacks", "positions", "users" RESTART IDENTITY CASCADE',
  );

// 프로필 항목별로 비울 수 있는 사용자. 기본은 모든 항목을 채운 사용자
export type ProfileGap = "introduction" | "links" | "positions" | "techStacks";

export const loginAs = async (nickname: string, gap?: ProfileGap) => {
  const user = await prisma.user.create({
    data: {
      email: `${nickname}@example.com`,
      nickname,
      passwordHash: await bcrypt.hash(PASSWORD, 4),
      introduction: gap === "introduction" ? null : "안녕하세요",
      links: gap === "links" ? [] : [`https://example.com/${nickname}`],
      ...(gap === "positions" ? {} : { positions: { create: { position: { create: { name: `프로필 포지션 ${nickname}` } } } } }),
      ...(gap === "techStacks" ? {} : { techStacks: { create: { techStack: { create: { name: `프로필 기술 ${nickname}` } } } } }),
    },
  });
  const agent = request.agent(app);
  const res = await agent.post("/users/login").send({ email: user.email, password: PASSWORD });
  expect(res.status).toBe(200);
  return { agent, user };
};
