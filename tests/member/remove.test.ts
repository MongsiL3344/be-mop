import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { app } from "../../src/app.js";
import { prisma } from "../../src/lib/db.js";
import { loginAs, openRecruitment, removeUrl, setupTeam, truncateAll } from "./helpers.js";

const REASON = "연락이 2주째 되지 않아요";

beforeEach(async () => {
  await truncateAll();
});

afterAll(async () => {
  await prisma.$disconnect();
});

const memberRow = (projectId: string, userId: string) =>
  prisma.projectMember.findFirstOrThrow({ where: { projectId, userId }, orderBy: { joinedAt: "desc" } });

describe("POST /projects/:id/members/:userId/remove 팀원 추방", () => {
  describe("성공", () => {
    it("팀장이 사유와 함께 추방하면 204이고, 나간 시각과 앞뒤 공백을 지운 사유가 기록된다", async () => {
      const { leader, member, projectId } = await setupTeam();

      const res = await leader.agent.post(removeUrl(projectId, member.user.id)).send({ reason: `  ${REASON}  ` });

      expect(res.status).toBe(204);
      expect(res.body).toEqual({});
      const row = await memberRow(projectId, member.user.id);
      expect(row.leftAt).toBeInstanceOf(Date);
      expect(row.removalReason).toBe(REASON);
    });

    it("추방된 사람에게 '팀에서 추방되었어요' 알림이 가고, 알림에는 사유가 없다", async () => {
      const { leader, member, projectId } = await setupTeam();

      await leader.agent.post(removeUrl(projectId, member.user.id)).send({ reason: REASON });

      const notifications = await prisma.notification.findMany({ where: { userId: member.user.id } });
      expect(notifications.map((n) => n.content)).toEqual(["「MOP」 팀에서 추방되었어요."]);
    });

    it("추방되면 팀원 목록에서 빠지고, 추방된 사람은 프로젝트 상세와 팀원 목록을 볼 수 없다", async () => {
      const { leader, member, projectId } = await setupTeam();

      await leader.agent.post(removeUrl(projectId, member.user.id)).send({ reason: REASON });

      const list = await leader.agent.get(`/projects/${projectId}/members`);
      expect(list.body.items.map((m: { id: string }) => m.id)).toEqual([leader.user.id]);
      expect((await member.agent.get(`/projects/${projectId}`)).status).toBe(403);
      expect((await member.agent.get(`/projects/${projectId}/members`)).status).toBe(403);
    });

    it("추방하면 그 포지션의 자리가 비어 다음 공고에서 다시 모집할 수 있다", async () => {
      const { leader, member, projectId, ppId } = await setupTeam();
      // 정원 2 중 member가 한 자리 → 남은 자리 1이라 2명 모집은 400
      expect((await openRecruitment(leader.agent, projectId, ppId, 2)).status).toBe(400);

      await leader.agent.post(removeUrl(projectId, member.user.id)).send({ reason: REASON });

      expect((await openRecruitment(leader.agent, projectId, ppId, 2)).status).toBe(201);
    });

    it("선발이 진행 중인 공고가 있어도 합류한 팀원을 추방할 수 있다", async () => {
      const { leader, member, projectId, recruitmentId } = await setupTeam();
      await prisma.recruitment.update({ where: { id: recruitmentId }, data: { closedAt: null, selectionConfirmedAt: new Date() } });

      const res = await leader.agent.post(removeUrl(projectId, member.user.id)).send({ reason: REASON });

      expect(res.status).toBe(204);
    });
  });

  describe("거절", () => {
    it("로그인하지 않으면 401", async () => {
      const { member, projectId } = await setupTeam();

      const res = await request(app).post(removeUrl(projectId, member.user.id)).send({ reason: REASON });

      expect(res.status).toBe(401);
    });

    it.each([
      ["사유 없음", {}],
      ["빈 사유", { reason: "" }],
      ["공백뿐인 사유", { reason: "   " }],
      ["201자 사유", { reason: "가".repeat(201) }],
      ["제어문자가 든 사유", { reason: "사유\u0000" }],
      ["문자열이 아닌 사유", { reason: 1 }],
    ])("%s이면 400이고 팀원은 그대로다", async (_name, body) => {
      const { leader, member, projectId } = await setupTeam();

      const res = await leader.agent.post(removeUrl(projectId, member.user.id)).send(body);

      expect(res.status).toBe(400);
      expect((await memberRow(projectId, member.user.id)).leftAt).toBeNull();
    });

    it("사유는 200자(이모지 1개 = 1자)까지 받는다", async () => {
      const { leader, member, projectId } = await setupTeam();

      const res = await leader.agent.post(removeUrl(projectId, member.user.id)).send({ reason: "😀".repeat(200) });

      expect(res.status).toBe(204);
    });

    it("id가 uuid가 아니면 400", async () => {
      const { leader, projectId } = await setupTeam();

      const res = await leader.agent.post(removeUrl(projectId, "abc")).send({ reason: REASON });

      expect(res.status).toBe(400);
    });

    it("없는 프로젝트·삭제된 프로젝트면 404", async () => {
      const { leader, member, projectId } = await setupTeam();
      expect((await leader.agent.post(removeUrl(randomUUID(), member.user.id)).send({ reason: REASON })).status).toBe(404);

      await prisma.project.update({ where: { id: projectId }, data: { deletedAt: new Date() } });

      expect((await leader.agent.post(removeUrl(projectId, member.user.id)).send({ reason: REASON })).status).toBe(404);
    });

    it("팀장이 아닌 팀원이 추방하려 하면 403", async () => {
      const { member, leader, projectId } = await setupTeam();

      const res = await member.agent.post(removeUrl(projectId, leader.user.id)).send({ reason: REASON });

      expect(res.status).toBe(403);
      expect(res.body).toEqual({ error: "프로젝트 팀장만 팀원을 추방할 수 있습니다" });
    });

    it("팀장 자신을 추방하려 하면 400", async () => {
      const { leader, projectId } = await setupTeam();

      const res = await leader.agent.post(removeUrl(projectId, leader.user.id)).send({ reason: REASON });

      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: "팀장은 추방할 수 없습니다" });
    });

    it("팀원이 아닌 사람·이미 추방된 사람이면 404이고 알림은 한 번만 간다", async () => {
      const { leader, member, projectId } = await setupTeam();
      const outsider = await loginAs("outsider");
      expect((await leader.agent.post(removeUrl(projectId, outsider.user.id)).send({ reason: REASON })).status).toBe(404);

      await leader.agent.post(removeUrl(projectId, member.user.id)).send({ reason: REASON });
      const again = await leader.agent.post(removeUrl(projectId, member.user.id)).send({ reason: "다른 사유" });

      expect(again.status).toBe(404);
      expect(again.body).toEqual({ error: "현재 팀원이 아닙니다" });
      expect((await memberRow(projectId, member.user.id)).removalReason).toBe(REASON);
      expect(await prisma.notification.count({ where: { userId: member.user.id } })).toBe(1);
    });

    it("동시에 두 번 추방하면 하나만 204이고 나머지는 404", async () => {
      const { leader, member, projectId } = await setupTeam();

      const results = await Promise.all([
        leader.agent.post(removeUrl(projectId, member.user.id)).send({ reason: "첫 번째" }),
        leader.agent.post(removeUrl(projectId, member.user.id)).send({ reason: "두 번째" }),
      ]);

      expect(results.map((r) => r.status).sort()).toEqual([204, 404]);
      expect(await prisma.notification.count({ where: { userId: member.user.id } })).toBe(1);
    });
  });
});

describe("추방된 사람의 지원", () => {
  it("같은 프로젝트의 새 공고에 지원하면 403 '이 프로젝트에서 추방되어 지원할 수 없습니다'", async () => {
    const { leader, member, projectId, ppId } = await setupTeam();
    await leader.agent.post(removeUrl(projectId, member.user.id)).send({ reason: REASON });
    const recruitment = await openRecruitment(leader.agent, projectId, ppId);

    const res = await member.agent
      .post("/applications")
      .send({ recruitmentId: recruitment.body.id, projectPositionId: ppId, introduction: "다시 지원합니다" });

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: "이 프로젝트에서 추방되어 지원할 수 없습니다" });
    expect(await prisma.application.count({ where: { recruitmentId: recruitment.body.id } })).toBe(0);
  });

  it("추방되지 않은 다른 사용자는 같은 공고에 지원할 수 있다", async () => {
    const { leader, member, projectId, ppId } = await setupTeam();
    await leader.agent.post(removeUrl(projectId, member.user.id)).send({ reason: REASON });
    const recruitment = await openRecruitment(leader.agent, projectId, ppId);
    const other = await loginAs("other");

    const res = await other.agent
      .post("/applications")
      .send({ recruitmentId: recruitment.body.id, projectPositionId: ppId, introduction: "지원합니다" });

    expect(res.status).toBe(201);
  });
});

describe("GET /applications/me 추방 표시", () => {
  it("추방된 프로젝트에 합류했던 지원서는 removal에 사유와 추방 시각을 담는다", async () => {
    const { leader, member, projectId, applicationId } = await setupTeam();
    await leader.agent.post(removeUrl(projectId, member.user.id)).send({ reason: REASON });
    const row = await memberRow(projectId, member.user.id);

    const res = await member.agent.get("/applications/me");

    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0]).toMatchObject({
      id: applicationId,
      status: "ACCEPTED",
      removal: { reason: REASON, removedAt: row.leftAt?.toISOString() },
    });
  });

  it("추방되지 않았으면 removal은 null", async () => {
    const { member } = await setupTeam();

    const res = await member.agent.get("/applications/me");

    expect(res.body.items[0]).toMatchObject({ status: "ACCEPTED", removal: null });
  });

  it("합류하지 않은(비활성) 지원서는 같은 프로젝트에서 추방됐어도 removal이 null", async () => {
    const { leader, member, projectId, ppId, recruitmentId } = await setupTeam();
    // 추방 전에 낸 다른 지원서(데이터로 직접 만든 비활성 상태)
    await prisma.application.create({
      data: { recruitmentId, projectPositionId: ppId, applicantId: member.user.id, introduction: "예전 지원", status: "INACTIVE" },
    });
    await leader.agent.post(removeUrl(projectId, member.user.id)).send({ reason: REASON });

    const res = await member.agent.get("/applications/me");

    const byStatus = Object.fromEntries(res.body.items.map((i: { status: string; removal: unknown }) => [i.status, i.removal]));
    expect(byStatus).toEqual({ ACCEPTED: { reason: REASON, removedAt: expect.any(String) }, INACTIVE: null });
  });
});
