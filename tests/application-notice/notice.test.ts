import bcrypt from "bcrypt";
import request from "supertest";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { app } from "../../src/app.js";
import { prisma } from "../../src/lib/db.js";

const PASSWORD = "password1";
const NOTICE = "「MOP」에 새로운 지원자가 있어요";

const truncateAll = () =>
  prisma.$executeRawUnsafe(
    'TRUNCATE TABLE "chat_reads", "chat_messages", "chat_rooms", "notifications", "applications", "recruitment_positions", "recruitments", "project_members", "project_positions", "project_tech_stacks", "projects", "user_tech_stacks", "user_positions", "tech_stacks", "positions", "users" RESTART IDENTITY CASCADE',
  );

// 프로필을 모두 채운 사용자를 만들고 로그인한 agent(세션 쿠키 유지)를 돌려준다
const loginAs = async (nickname: string) => {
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

// 팀장이 프로젝트 "MOP"(백엔드 정원 3)를 만들고 공고(백엔드 2명)를 등록 API로 올린 상태
const setupRecruitment = async () => {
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
      members: { create: { userId: leader.user.id, role: "LEADER" } },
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
  return { leader, ppId: pp.id, recruitmentId: String(created.body.id) };
};

const noticesOf = (userId: string) =>
  prisma.notification.findMany({ where: { userId }, orderBy: { createdAt: "asc" }, select: { content: true } });

beforeEach(async () => {
  await truncateAll();
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe("새 지원자 알림", () => {
  it("지원서를 제출하면 팀장에게 '「프로젝트명」에 새로운 지원자가 있어요' 알림이 오고, 지원자에게는 오지 않는다", async () => {
    const { leader, ppId, recruitmentId } = await setupRecruitment();
    const applicant = await loginAs("applicant");

    const res = await applicant.agent.post("/applications").send({ recruitmentId, projectPositionId: ppId, introduction: "지원합니다" });

    expect(res.status).toBe(201);
    expect(await noticesOf(leader.user.id)).toEqual([{ content: NOTICE }]);
    expect(await noticesOf(applicant.user.id)).toEqual([]);
  });

  it("지원서마다 알림이 하나씩 온다", async () => {
    const { leader, ppId, recruitmentId } = await setupRecruitment();
    const first = await loginAs("first");
    const second = await loginAs("second");

    await first.agent.post("/applications").send({ recruitmentId, projectPositionId: ppId, introduction: "첫째" });
    await second.agent.post("/applications").send({ recruitmentId, projectPositionId: ppId, introduction: "둘째" });

    expect(await noticesOf(leader.user.id)).toEqual([{ content: NOTICE }, { content: NOTICE }]);
  });

  it("공고 수정 뒤 다시 지원해도 알림이 온다", async () => {
    const { leader, ppId, recruitmentId } = await setupRecruitment();
    const applicant = await loginAs("applicant");
    await applicant.agent.post("/applications").send({ recruitmentId, projectPositionId: ppId, introduction: "처음" });
    const edited = await leader.agent.patch(`/recruitments/${recruitmentId}`).send({ title: "수정한 공고" });
    expect(edited.status).toBe(200);

    const again = await applicant.agent.post("/applications").send({ recruitmentId, projectPositionId: ppId, introduction: "다시" });

    expect(again.status).toBe(201);
    expect(await noticesOf(leader.user.id)).toEqual([{ content: NOTICE }, { content: NOTICE }]);
  });

  it("지원이 거절되면(이미 지원·모집하지 않는 포지션) 알림이 오지 않는다", async () => {
    const { leader, ppId, recruitmentId } = await setupRecruitment();
    const applicant = await loginAs("applicant");
    await applicant.agent.post("/applications").send({ recruitmentId, projectPositionId: ppId, introduction: "처음" });

    const duplicate = await applicant.agent.post("/applications").send({ recruitmentId, projectPositionId: ppId, introduction: "또" });
    const other = await loginAs("other");
    const wrongPosition = await other.agent
      .post("/applications")
      .send({ recruitmentId, projectPositionId: "00000000-0000-4000-8000-000000000000", introduction: "지원" });

    expect(duplicate.status).toBe(409);
    expect(wrongPosition.status).toBe(400);
    expect(await noticesOf(leader.user.id)).toEqual([{ content: NOTICE }]);
  });

  it("팀장이 탈퇴했으면 알림 없이 지원은 성공한다", async () => {
    const { leader, ppId, recruitmentId } = await setupRecruitment();
    await prisma.user.update({ where: { id: leader.user.id }, data: { deletedAt: new Date() } });
    const applicant = await loginAs("applicant");

    const res = await applicant.agent.post("/applications").send({ recruitmentId, projectPositionId: ppId, introduction: "지원합니다" });

    expect(res.status).toBe(201);
    expect(await noticesOf(leader.user.id)).toEqual([]);
  });
});
