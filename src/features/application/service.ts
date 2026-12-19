import { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/db.js";
import { httpError } from "../../lib/errors.js";
import { assertProfileCompleted } from "../../lib/profile.js";
import { broadcastChatMessage, createSystemMessage, type ChatMessage } from "../../lib/chat.js";
import { createNotification } from "../../lib/notification.js";
import { byNameIgnoringCase } from "../../lib/sort.js";
import type { ConfirmSelectionInput, CreateApplicationInput, ListMyApplicationsQuery } from "./dto/request.js";

const RECRUITMENT_NOT_FOUND = "공고를 찾을 수 없습니다";
const ALREADY_APPLIED = "이미 지원한 공고입니다";
const REMOVED_FROM_PROJECT = "이 프로젝트에서 추방되어 지원할 수 없습니다";
const APPLICATION_NOT_FOUND = "지원서를 찾을 수 없습니다";
const CLOSED_RECRUITMENT = "마감된 공고의 지원서는 볼 수 없습니다";

// 합류 제안 응답 기한: 제안한 뒤 24시간
const OFFER_RESPONSE_HOURS = 24;

// 지원서 응답에 담는 필드. 제출 응답과 내 지원 내역의 항목이 같은 형태
const applicationSelect = {
  id: true,
  introduction: true,
  status: true,
  waitlistRank: true,
  offeredAt: true,
  offerExpiresAt: true,
  acceptedAt: true,
  createdAt: true,
  projectPosition: { select: { id: true, position: { select: { name: true } } } },
  recruitment: {
    select: {
      id: true,
      title: true,
      closedAt: true,
      selectionConfirmedAt: true,
      deletedAt: true,
      editedAt: true,
      project: { select: { id: true, name: true, deletedAt: true } },
      positions: { select: { projectPositionId: true } },
    },
  },
} satisfies Prisma.ApplicationSelect;

type ApplicationRow = Prisma.ApplicationGetPayload<{ select: typeof applicationSelect }>;

/**
 * 지원서를 응답 형태로 바꾼다. 화면이 바로 쓸 수 있도록 상태를 함께 계산한다
 * - editedAfterApply: 지원한 뒤 공고가 수정됨
 * - positionRemoved: 제출 상태인데 지원한 포지션이 지금 공고에서 빠짐
 * - canReapply: 제출 상태이고, 공고가 열려 있고(선발 전), 지원한 뒤 공고가 수정됨 → 한 번 더 지원할 수 있음
 */
const toApplication = ({ projectPosition, recruitment, ...application }: ApplicationRow) => {
  const { editedAt, closedAt, selectionConfirmedAt, deletedAt, project, positions } = recruitment;
  const deleted = deletedAt !== null || project.deletedAt !== null;
  const editedAfterApply = editedAt !== null && application.createdAt < editedAt;
  const submitted = application.status === "SUBMITTED";
  return {
    ...application,
    position: { projectPositionId: projectPosition.id, name: projectPosition.position.name },
    recruitment: {
      id: recruitment.id,
      title: recruitment.title,
      closedAt,
      selectionConfirmedAt,
      editedAt,
      deleted,
      project: { id: project.id, name: project.name },
    },
    editedAfterApply,
    positionRemoved: submitted && !positions.some((p) => p.projectPositionId === projectPosition.id),
    canReapply: submitted && editedAfterApply && closedAt === null && selectionConfirmedAt === null && !deleted,
  };
};

/**
 * 공고에 지원한다. 공고당 1인 1개이며, 내 지원서가 모두 공고의 마지막 수정(editedAt) 전에 제출됐으면 한 번 더 지원할 수 있다.
 * 다시 지원하면 이전 제출 지원서는 REPLACED가 되고, 둘은 하나의 트랜잭션이다.
 * 검사 순서: 공고 존재(404) → 마감·선발 확정(409) → 프로젝트 팀원 여부(403) → 이 프로젝트에서 추방됨(403) → 프로필 미완성(403) → 모집 포지션(400) → 이미 지원(409)
 * 제출하면(재지원 포함) 팀장에게 "「프로젝트명」에 새로운 지원자가 있어요" 알림을 보낸다. 알림이 실패해도 지원은 성공이다
 */
export const createApplication = async (
  userId: string,
  { recruitmentId, projectPositionId, introduction }: CreateApplicationInput,
) => {
  const recruitment = await prisma.recruitment.findFirst({
    where: { id: recruitmentId, deletedAt: null, project: { deletedAt: null } },
    select: {
      projectId: true,
      closedAt: true,
      selectionConfirmedAt: true,
      editedAt: true,
      positions: { select: { projectPositionId: true } },
      project: { select: { name: true, leaderId: true } },
    },
  });
  if (!recruitment) throw httpError(404, RECRUITMENT_NOT_FOUND);
  if (recruitment.closedAt) throw httpError(409, "마감된 공고에는 지원할 수 없습니다");
  if (recruitment.selectionConfirmedAt) throw httpError(409, "선발이 진행 중인 공고에는 지원할 수 없습니다");

  // 팀장을 포함해 지금 프로젝트에 있는 팀원은 지원할 수 없다
  const member = await prisma.projectMember.findFirst({
    where: { projectId: recruitment.projectId, userId, leftAt: null },
    select: { id: true },
  });
  if (member) throw httpError(403, "프로젝트 팀원은 지원할 수 없습니다");
  // 이 프로젝트에서 추방된 사람은 다시 지원할 수 없다
  const removed = await prisma.projectMember.findFirst({
    where: { projectId: recruitment.projectId, userId, removalReason: { not: null } },
    select: { id: true },
  });
  if (removed) throw httpError(403, REMOVED_FROM_PROJECT);
  await assertProfileCompleted(userId);

  if (!recruitment.positions.some((p) => p.projectPositionId === projectPositionId)) {
    throw httpError(400, "공고에서 모집하지 않는 포지션입니다");
  }

  // 가장 최근 지원서가 마지막 수정 이후에 제출됐으면(또는 수정한 적이 없으면) 이미 지원한 것
  const latest = await prisma.application.findFirst({
    where: { recruitmentId, applicantId: userId },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
  });
  const { editedAt } = recruitment;
  if (latest && (editedAt === null || latest.createdAt >= editedAt)) throw httpError(409, ALREADY_APPLIED);

  try {
    const application = await prisma.$transaction(async (tx) => {
      // 재지원: 마지막 수정 전에 낸 제출 지원서를 대체됨으로. 처음 지원이면 0건.
      // 수정 뒤에 낸 지원서는 건드리지 않으므로, 동시에 두 번 제출하면 부분 유니크 위반(409)으로 하나만 남는다
      if (editedAt) {
        await tx.application.updateMany({
          where: { recruitmentId, applicantId: userId, status: "SUBMITTED", createdAt: { lt: editedAt } },
          data: { status: "REPLACED" },
        });
      }
      return tx.application.create({
        // 제출 시각은 공고 수정 시각(editedAt)과 같은 서버 시계로 기록해 수정 전/후 비교가 어긋나지 않게 한다
        data: { recruitmentId, projectPositionId, applicantId: userId, introduction, createdAt: new Date() },
        select: applicationSelect,
      });
    });
    await sendNotifications(
      [{ userId: recruitment.project.leaderId, content: `「${recruitment.project.name}」에 새로운 지원자가 있어요` }],
      "새 지원자 알림 저장 실패",
    );
    return toApplication(application);
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError) {
      // 같은 사람이 동시에 두 번 제출해 제출 상태 지원서 부분 유니크 위반
      if (err.code === "P2002") throw httpError(409, ALREADY_APPLIED);
      // 확인 뒤 저장 전에 공고나 프로젝트 포지션이 지워지면 외래 키 위반
      if (err.code === "P2003") throw httpError(404, RECRUITMENT_NOT_FOUND);
    }
    throw err;
  }
};

/**
 * 내 지원 내역을 최신순으로 조회한다. 모든 상태(대체됨·비활성 포함)와 삭제된 공고의 지원서도 본인에게는 보인다.
 * 합류한 뒤 그 프로젝트에서 추방됐으면 removal에 추방 시각과 사유를 담는다(그 밖에는 null)
 */
export const listMyApplications = async (userId: string, { recruitmentId }: ListMyApplicationsQuery) => {
  // 응답 기한이 지난 합류 제안을 먼저 정리해 최신 선발 상태를 보여 준다
  await processExpiredOffers();
  const rows = await prisma.application.findMany({
    where: { applicantId: userId, ...(recruitmentId ? { recruitmentId } : {}) },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: applicationSelect,
  });
  // 내가 추방된 프로젝트. 추방되면 다시 지원할 수 없으므로 프로젝트당 많아야 하나다
  const removals = await prisma.projectMember.findMany({
    where: { userId, removalReason: { not: null } },
    select: { projectId: true, leftAt: true, removalReason: true },
  });
  const removalByProject = new Map(removals.map((r) => [r.projectId, { reason: r.removalReason, removedAt: r.leftAt }]));
  return {
    items: rows.map((row) => ({
      ...toApplication(row),
      removal: row.status === "ACCEPTED" ? (removalByProject.get(row.recruitment.project.id) ?? null) : null,
    })),
  };
};

// 공고 수정 기준선(editedAt)으로 본 지원서의 위치. 수정한 적 없으면 null
const editPhaseOf = (createdAt: Date, editedAt: Date | null) =>
  editedAt === null ? null : createdAt >= editedAt ? "AFTER" : "BEFORE";

// 선발 확정 뒤 표의 상태 순서: 합격(제안) → 팀원 합류 → 예비(번호순) → 그 밖(탈락 등)
const SELECTION_ORDER: Record<string, number> = { OFFERED: 0, ACCEPTED: 1, WAITLISTED: 2 };
const selectionOrderOf = (status: string) => SELECTION_ORDER[status] ?? 3;

/**
 * 팀장이 모집 중인 공고의 지원서 표를 본다. 대체된(REPLACED) 지원서는 빼므로 한 사람은 한 번만 나온다.
 * 선발 전에는 제출 시각 최신순(재지원한 사람은 재지원 시각 기준),
 * 선발 확정 뒤에는 합격 → 팀원 합류 → 예비(포지션별 번호순) → 탈락 순이다.
 * 검사 순서: 공고 존재(404, 삭제 포함) → 팀장 여부(403) → 마감(409)
 */
export const listRecruitmentApplications = async (userId: string, recruitmentId: string) => {
  // 응답 기한이 지난 합류 제안을 먼저 정리해 최신 선발 상태를 보여 준다
  await processExpiredOffers();
  const recruitment = await prisma.recruitment.findFirst({
    where: { id: recruitmentId, deletedAt: null, project: { deletedAt: null } },
    select: {
      id: true,
      title: true,
      closedAt: true,
      selectionConfirmedAt: true,
      editedAt: true,
      project: { select: { leaderId: true } },
      positions: {
        select: { projectPositionId: true, count: true, projectPosition: { select: { position: { select: { name: true } } } } },
      },
    },
  });
  if (!recruitment) throw httpError(404, RECRUITMENT_NOT_FOUND);
  if (recruitment.project.leaderId !== userId) throw httpError(403, "프로젝트 팀장만 지원서를 볼 수 있습니다");
  if (recruitment.closedAt) throw httpError(409, CLOSED_RECRUITMENT);

  // (공고, 제출 시각 desc) 인덱스로 읽는다. 대체된 지원서는 재지원 표시를 위해서만 쓴다
  const rows = await prisma.application.findMany({
    where: { recruitmentId },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: {
      id: true,
      status: true,
      waitlistRank: true,
      offerExpiresAt: true,
      createdAt: true,
      applicant: { select: { id: true, nickname: true, deletedAt: true } },
      projectPosition: { select: { id: true, position: { select: { name: true } } } },
    },
  });
  const reappliedIds = new Set(rows.filter((r) => r.status === "REPLACED").map((r) => r.applicant.id));
  const recruitingIds = new Set(recruitment.positions.map((p) => p.projectPositionId));

  const items = rows
    .filter((r) => r.status !== "REPLACED")
    .map(({ applicant, projectPosition, ...row }) => ({
      ...row,
      applicant: { id: applicant.id, nickname: applicant.nickname, deleted: applicant.deletedAt !== null },
      position: { projectPositionId: projectPosition.id, name: projectPosition.position.name },
      editPhase: editPhaseOf(row.createdAt, recruitment.editedAt),
      reapplied: reappliedIds.has(applicant.id),
      positionRemoved: !recruitingIds.has(projectPosition.id),
    }));
  // 선발 확정 뒤에는 상태 순서로 다시 정렬한다(같은 순서 안에서는 기존 최신순 유지)
  if (recruitment.selectionConfirmedAt) {
    items.sort(
      (a, b) =>
        selectionOrderOf(a.status) - selectionOrderOf(b.status) ||
        (a.status === "WAITLISTED" && b.status === "WAITLISTED"
          ? a.position.name.localeCompare(b.position.name) || (a.waitlistRank ?? 0) - (b.waitlistRank ?? 0)
          : 0),
    );
  }

  return {
    recruitment: {
      id: recruitment.id,
      title: recruitment.title,
      editedAt: recruitment.editedAt,
      selectionConfirmedAt: recruitment.selectionConfirmedAt,
      positions: recruitment.positions
        .map((p) => ({ projectPositionId: p.projectPositionId, name: p.projectPosition.position.name, count: p.count }))
        .sort(byNameIgnoringCase),
    },
    items,
  };
};

/**
 * 지원서 상세. 지원자 본인은 언제나 볼 수 있다(대체됨·삭제된 공고 포함).
 * 팀장은 모집 중인 공고의, 대체되지 않은 지원서만 볼 수 있다.
 * 없는 지원서 404, 팀장·본인이 아니면 403, 팀장에게 대체됨·삭제된 공고는 404, 마감된 공고는 409
 */
export const getApplication = async (userId: string, id: string) => {
  // 응답 기한이 지난 합류 제안을 먼저 정리해 최신 선발 상태를 보여 준다
  await processExpiredOffers();
  const application = await prisma.application.findUnique({
    where: { id },
    select: {
      id: true,
      introduction: true,
      status: true,
      waitlistRank: true,
      offeredAt: true,
      offerExpiresAt: true,
      acceptedAt: true,
      createdAt: true,
      recruitmentId: true,
      applicant: {
        select: {
          id: true,
          nickname: true,
          introduction: true,
          links: true,
          deletedAt: true,
          positions: { select: { position: { select: { id: true, name: true } } } },
          techStacks: { select: { techStack: { select: { id: true, name: true } } } },
        },
      },
      projectPosition: { select: { id: true, position: { select: { name: true } } } },
      recruitment: {
        select: {
          id: true,
          title: true,
          closedAt: true,
          selectionConfirmedAt: true,
          deletedAt: true,
          editedAt: true,
          project: { select: { id: true, name: true, leaderId: true, deletedAt: true } },
          positions: { select: { projectPositionId: true } },
        },
      },
    },
  });
  if (!application) throw httpError(404, APPLICATION_NOT_FOUND);

  const { applicant, projectPosition, recruitment, recruitmentId, ...rest } = application;
  const isApplicant = applicant.id === userId;
  const isLeader = recruitment.project.leaderId === userId;
  if (!isApplicant && !isLeader) throw httpError(403, "프로젝트 팀장과 지원자 본인만 볼 수 있습니다");

  const deleted = recruitment.deletedAt !== null || recruitment.project.deletedAt !== null;
  if (!isApplicant) {
    if (application.status === "REPLACED" || deleted) throw httpError(404, APPLICATION_NOT_FOUND);
    if (recruitment.closedAt) throw httpError(409, CLOSED_RECRUITMENT);
  }

  // 재지원 여부: 같은 공고에 같은 사람의 대체된 지원서가 있으면서, 이 지원서가 대체된 것이 아님
  const replacedCount =
    application.status === "REPLACED"
      ? 0
      : await prisma.application.count({ where: { recruitmentId, applicantId: applicant.id, status: "REPLACED" } });

  return {
    ...rest,
    applicant: {
      id: applicant.id,
      nickname: applicant.nickname,
      deleted: applicant.deletedAt !== null,
      introduction: applicant.introduction,
      links: applicant.links,
      positions: applicant.positions.map((p) => p.position).sort(byNameIgnoringCase),
      techStacks: applicant.techStacks.map((t) => t.techStack).sort(byNameIgnoringCase),
    },
    position: { projectPositionId: projectPosition.id, name: projectPosition.position.name },
    recruitment: {
      id: recruitment.id,
      title: recruitment.title,
      closedAt: recruitment.closedAt,
      selectionConfirmedAt: recruitment.selectionConfirmedAt,
      editedAt: recruitment.editedAt,
      deleted,
      project: { id: recruitment.project.id, name: recruitment.project.name },
    },
    editPhase: editPhaseOf(application.createdAt, recruitment.editedAt),
    reapplied: replacedCount > 0,
    positionRemoved:
      application.status === "SUBMITTED" &&
      !recruitment.positions.some((p) => p.projectPositionId === projectPosition.id),
  };
};

/**
 * 팀장이 선발을 확정한다. 포지션별로 합격자에게 합류 제안(OFFERED, 응답 기한 24시간)을 보내고,
 * 예비 합격자(WAITLISTED)에게 번호를 매기고, 고르지 않은 검토 중 지원서는 탈락(REJECTED)시킨다.
 * 공고에 선발 확정 시각을 기록해 이후 새 지원·재지원·수정·삭제를 막는다. 모두 하나의 트랜잭션이며, 저장 뒤 알림을 보낸다.
 * 검사 순서: 공고 존재(404) → 팀장 여부(403) → 마감·이미 확정(409) → 포지션·인원 규칙(400) → 지원서 규칙(400)
 */
export const confirmSelection = async (userId: string, recruitmentId: string, { positions }: ConfirmSelectionInput) => {
  const recruitment = await prisma.recruitment.findFirst({
    where: { id: recruitmentId, deletedAt: null, project: { deletedAt: null } },
    select: {
      title: true,
      closedAt: true,
      selectionConfirmedAt: true,
      project: { select: { leaderId: true } },
      positions: {
        select: { projectPositionId: true, count: true, projectPosition: { select: { position: { select: { name: true } } } } },
      },
    },
  });
  if (!recruitment) throw httpError(404, RECRUITMENT_NOT_FOUND);
  if (recruitment.project.leaderId !== userId) throw httpError(403, "프로젝트 팀장만 선발할 수 있습니다");
  if (recruitment.closedAt) throw httpError(409, "마감된 공고입니다");
  if (recruitment.selectionConfirmedAt) throw httpError(409, "이미 선발을 확정한 공고입니다");

  // 포지션별 모집 인원 규칙
  const countById = new Map(recruitment.positions.map((p) => [p.projectPositionId, p.count]));
  const nameById = new Map(recruitment.positions.map((p) => [p.projectPositionId, p.projectPosition.position.name]));
  for (const { projectPositionId, offers, waitlist } of positions) {
    const count = countById.get(projectPositionId);
    if (count === undefined) throw httpError(400, "공고에서 모집하지 않는 포지션입니다");
    if (offers.length > count) throw httpError(400, "합격자는 모집 인원보다 많을 수 없습니다");
    if (waitlist.length > 0 && offers.length < count) {
      throw httpError(400, "예비 합격자는 합격자를 모집 인원만큼 뽑은 포지션에서만 둘 수 있습니다");
    }
    if (offers.length + waitlist.length > count * 3) {
      throw httpError(400, "합격자와 예비 합격자는 모집 인원의 3배까지 뽑을 수 있습니다");
    }
  }
  if (positions.every((p) => p.offers.length === 0)) throw httpError(400, "합격자를 한 명 이상 뽑아야 합니다");

  // 고른 지원서는 모두 이 공고의 검토 중 지원서이고, 지원한 포지션과 같은 포지션에 있어야 한다
  const submitted = await prisma.application.findMany({
    where: { recruitmentId, status: "SUBMITTED" },
    select: { id: true, applicantId: true, projectPositionId: true },
  });
  const submittedById = new Map(submitted.map((a) => [a.id, a]));
  for (const { projectPositionId, offers, waitlist } of positions) {
    for (const id of [...offers, ...waitlist]) {
      const application = submittedById.get(id);
      if (!application) throw httpError(400, "검토 중인 지원서만 선발할 수 있습니다");
      if (application.projectPositionId !== projectPositionId) {
        throw httpError(400, "지원한 포지션과 다른 포지션으로 선발할 수 없습니다");
      }
    }
  }

  const now = new Date();
  const offerExpiresAt = new Date(now.getTime() + OFFER_RESPONSE_HOURS * 60 * 60 * 1000);
  const offerIds = positions.flatMap((p) => p.offers);
  const waitlistIds = new Set(positions.flatMap((p) => p.waitlist));
  const rejected = submitted.filter((a) => !offerIds.includes(a.id) && !waitlistIds.has(a.id));
  const changed = "지원서 상태가 바뀌었습니다. 다시 시도해 주세요";

  await prisma.$transaction(async (tx) => {
    // 확인 뒤 다른 요청이 먼저 확정·마감·삭제했으면 0건 → 409(트랜잭션 취소)
    const confirmed = await tx.recruitment.updateMany({
      where: { id: recruitmentId, closedAt: null, deletedAt: null, selectionConfirmedAt: null },
      data: { selectionConfirmedAt: now },
    });
    if (confirmed.count === 0) throw httpError(409, "이미 선발을 확정한 공고입니다");

    const offered = await tx.application.updateMany({
      where: { id: { in: offerIds }, status: "SUBMITTED" },
      data: { status: "OFFERED", offeredAt: now, offerExpiresAt },
    });
    if (offered.count !== offerIds.length) throw httpError(409, changed);

    for (const { waitlist } of positions) {
      for (const [index, id] of waitlist.entries()) {
        const waitlisted = await tx.application.updateMany({
          where: { id, status: "SUBMITTED" },
          data: { status: "WAITLISTED", waitlistRank: index + 1 },
        });
        if (waitlisted.count !== 1) throw httpError(409, changed);
      }
    }

    await tx.application.updateMany({
      where: { recruitmentId, status: "SUBMITTED" },
      data: { status: "REJECTED" },
    });
  });

  // 알림. 저장이 실패해도 선발 확정은 성공으로 둔다(탈퇴한 사용자는 createNotification이 404로 거절)
  const { title } = recruitment;
  const messages = [
    ...positions.flatMap(({ projectPositionId, offers, waitlist }) => {
      const name = nameById.get(projectPositionId) ?? "";
      return [
        ...offers.map((id) => ({
          id,
          content: `「${title}」 ${name} 포지션에 합격했어요! ${OFFER_RESPONSE_HOURS}시간 안에 합류 제안에 응답해 주세요.`,
        })),
        ...waitlist.map((id, index) => ({
          id,
          content: `「${title}」 ${name} 포지션 예비 ${index + 1}번으로 선정됐어요. 합격자가 제안을 거절하면 차례가 와요.`,
        })),
      ];
    }),
    ...rejected.map(({ id }) => ({
      id,
      content: `「${title}」 공고에 지원해 주셔서 감사해요. 아쉽게도 이번에는 함께하지 못하게 됐어요.`,
    })),
  ];
  const results = await Promise.allSettled(
    messages.map(({ id, content }) => {
      const applicantId = submittedById.get(id)?.applicantId;
      return applicantId ? createNotification(applicantId, content) : Promise.resolve(null);
    }),
  );
  for (const result of results) {
    if (result.status === "rejected") console.error("선발 결과 알림 저장 실패", result.reason);
  }

  return listRecruitmentApplications(userId, recruitmentId);
};

type Message = { userId: string; content: string };

// 알림을 한꺼번에 보낸다. 실패해도 이미 끝난 처리는 성공으로 두고 기록만 남긴다(탈퇴한 사용자는 createNotification이 404로 거절)
const sendNotifications = async (messages: Message[], label: string) => {
  const results = await Promise.allSettled(messages.map(({ userId, content }) => createNotification(userId, content)));
  for (const result of results) {
    if (result.status === "rejected") console.error(label, result.reason);
  }
};

// 같은 공고의 선발 진행(만료·수락·거절)이 동시에 돌지 않도록 트랜잭션 안에서 공고 행을 잠근다
const lockRecruitment = (tx: Prisma.TransactionClient, recruitmentId: string) =>
  tx.$queryRaw`SELECT 1 FROM "recruitments" WHERE "id" = ${recruitmentId} FOR UPDATE`;

/**
 * 선발 중인 공고를 한 단계 진행한다. 공고 행을 잠근 트랜잭션 안에서 호출하며, 보낼 알림 목록을 돌려준다.
 * 1) 응답 기한이 지난 합류 제안 → EXPIRED
 * 2) 포지션별로 수락 인원이 모집 인원에 이르면 남은 예비 → REJECTED,
 *    아니면 빈자리(모집 인원 - 수락 - 응답 대기)만큼 앞 번호 예비 → OFFERED(새 응답 기한)
 * 3) 응답 대기·예비가 하나도 남지 않으면 선발이 끝난 것으로 보고 공고를 마감
 */
const advanceSelection = async (tx: Prisma.TransactionClient, recruitmentId: string, now: Date) => {
  const recruitment = await tx.recruitment.findUnique({
    where: { id: recruitmentId },
    select: {
      title: true,
      closedAt: true,
      deletedAt: true,
      selectionConfirmedAt: true,
      project: { select: { leaderId: true } },
      positions: {
        select: { projectPositionId: true, count: true, projectPosition: { select: { position: { select: { name: true } } } } },
      },
    },
  });
  if (!recruitment || recruitment.closedAt || recruitment.deletedAt || !recruitment.selectionConfirmedAt) return [];
  const { title } = recruitment;
  const { leaderId } = recruitment.project;
  const nameById = new Map(recruitment.positions.map((p) => [p.projectPositionId, p.projectPosition.position.name]));
  const nameOf = (projectPositionId: string) => nameById.get(projectPositionId) ?? "";
  const messages: Message[] = [];

  // 1) 응답 기한 만료
  const expired = await tx.application.findMany({
    where: { recruitmentId, status: "OFFERED", offerExpiresAt: { lte: now } },
    select: { id: true, applicantId: true, projectPositionId: true, applicant: { select: { nickname: true } } },
  });
  if (expired.length > 0) {
    await tx.application.updateMany({
      where: { id: { in: expired.map((a) => a.id) }, status: "OFFERED" },
      data: { status: "EXPIRED" },
    });
    for (const a of expired) {
      messages.push(
        {
          userId: a.applicantId,
          content: `「${title}」 ${nameOf(a.projectPositionId)} 포지션 합류 제안의 응답 기한이 지나 다음 지원자에게 차례가 넘어갔어요.`,
        },
        {
          userId: leaderId,
          content: `${a.applicant.nickname}님이 「${title}」 ${nameOf(a.projectPositionId)} 포지션 합류 제안에 기한 안에 응답하지 않았어요.`,
        },
      );
    }
  }

  // 2) 포지션별 예비 정리·승격
  const active = await tx.application.findMany({
    where: { recruitmentId, status: { in: ["OFFERED", "ACCEPTED", "WAITLISTED"] } },
    orderBy: { waitlistRank: "asc" },
    select: { id: true, status: true, applicantId: true, projectPositionId: true },
  });
  for (const { projectPositionId, count } of recruitment.positions) {
    const rows = active.filter((a) => a.projectPositionId === projectPositionId);
    const accepted = rows.filter((a) => a.status === "ACCEPTED").length;
    const offered = rows.filter((a) => a.status === "OFFERED").length;
    const waitlist = rows.filter((a) => a.status === "WAITLISTED");
    const name = nameOf(projectPositionId);

    if (accepted >= count) {
      if (waitlist.length === 0) continue;
      await tx.application.updateMany({
        where: { id: { in: waitlist.map((a) => a.id) }, status: "WAITLISTED" },
        data: { status: "REJECTED" },
      });
      for (const a of waitlist) {
        messages.push({
          userId: a.applicantId,
          content: `「${title}」 ${name} 포지션 모집이 다 차서 이번에는 함께하지 못하게 됐어요. 지원해 주셔서 감사해요.`,
        });
      }
      continue;
    }

    const promoted = waitlist.slice(0, Math.max(count - accepted - offered, 0));
    if (promoted.length === 0) continue;
    await tx.application.updateMany({
      where: { id: { in: promoted.map((a) => a.id) }, status: "WAITLISTED" },
      data: { status: "OFFERED", offeredAt: now, offerExpiresAt: new Date(now.getTime() + OFFER_RESPONSE_HOURS * 60 * 60 * 1000) },
    });
    for (const a of promoted) {
      messages.push({
        userId: a.applicantId,
        content: `「${title}」 ${name} 포지션 예비 차례가 와서 합격했어요! ${OFFER_RESPONSE_HOURS}시간 안에 합류 제안에 응답해 주세요.`,
      });
    }
  }

  // 3) 남은 응답 대기·예비가 없으면 마감
  const pending = await tx.application.count({ where: { recruitmentId, status: { in: ["OFFERED", "WAITLISTED"] } } });
  if (pending === 0) {
    await tx.recruitment.update({ where: { id: recruitmentId }, data: { closedAt: now } });
    const joined = await tx.application.count({ where: { recruitmentId, status: "ACCEPTED" } });
    const total = recruitment.positions.reduce((sum, p) => sum + p.count, 0);
    messages.push({
      userId: leaderId,
      content: `「${title}」 선발이 끝나 공고가 마감됐어요. 모집 ${total}명 중 ${joined}명이 합류했어요.`,
    });
  }
  return messages;
};

// 공고 하나의 선발을 진행하고(만료 정리·예비 승격·마감) 알림을 보낸다
const settleRecruitment = async (recruitmentId: string, now: Date) => {
  const messages = await prisma.$transaction(async (tx) => {
    await lockRecruitment(tx, recruitmentId);
    return advanceSelection(tx, recruitmentId, now);
  });
  await sendNotifications(messages, "선발 진행 알림 저장 실패");
};

/**
 * 응답 기한이 지난 합류 제안이 있는 공고를 모두 진행한다.
 * 서버의 1분 주기 타이머와, 선발 상태를 보여 주는 조회 직전에 호출한다(타이머가 늦어도 화면은 최신 상태).
 * 한 공고에서 실패해도 다른 공고는 계속 처리한다
 */
export const processExpiredOffers = async (now: Date = new Date()) => {
  const due = await prisma.application.findMany({
    where: { status: "OFFERED", offerExpiresAt: { lte: now } },
    distinct: ["recruitmentId"],
    select: { recruitmentId: true },
  });
  for (const { recruitmentId } of due) {
    try {
      await settleRecruitment(recruitmentId, now);
    } catch (err) {
      console.error("합류 제안 만료 처리 실패", recruitmentId, err);
    }
  }
};

/**
 * 합격자가 합류 제안에 응답한다. 수락하면 프로젝트 팀원(MEMBER)이 되고, 거절하면 차례가 다음 예비에게 넘어간다.
 * 응답과 그에 따른 선발 진행(예비 승격·남은 예비 탈락·공고 마감)은 하나의 트랜잭션이며, 저장 뒤 팀장과 관련 지원자에게 알림을 보낸다.
 * 검사 순서: 지원서 존재(404) → 본인 여부(403) → 응답 기한 지남(409) → 응답할 수 있는 제안인지(409)
 */
const respondToOffer = async (userId: string, id: string, accept: boolean) => {
  const found = await prisma.application.findUnique({ where: { id }, select: { applicantId: true } });
  if (!found) throw httpError(404, APPLICATION_NOT_FOUND);
  if (found.applicantId !== userId) throw httpError(403, "본인의 합류 제안에만 응답할 수 있습니다");

  // 기한이 지난 제안은 먼저 만료로 정리한다(만료 알림·예비 승격도 함께)
  await processExpiredOffers();

  const now = new Date();
  let messages: Message[];
  // 수락하면 팀 대화방에 남기는 합류 안내(대화방이 없으면 null)
  let joinMessage: ChatMessage | null = null;
  try {
    messages = await prisma.$transaction(async (tx) => {
      const { recruitmentId } = await tx.application.findUniqueOrThrow({ where: { id }, select: { recruitmentId: true } });
      await lockRecruitment(tx, recruitmentId);
      const application = await tx.application.findUniqueOrThrow({
        where: { id },
        select: {
          status: true,
          offerExpiresAt: true,
          projectPositionId: true,
          applicant: { select: { nickname: true } },
          projectPosition: { select: { position: { select: { name: true } } } },
          recruitment: { select: { title: true, project: { select: { id: true, leaderId: true } } } },
        },
      });
      const { status, offerExpiresAt } = application;
      if (status === "EXPIRED" || (status === "OFFERED" && offerExpiresAt !== null && offerExpiresAt <= now)) {
        throw httpError(409, "응답 기한이 지난 합류 제안입니다");
      }
      if (status !== "OFFERED") throw httpError(409, "응답할 수 있는 합류 제안이 아닙니다");

      const { title, project } = application.recruitment;
      await tx.application.update({
        where: { id },
        data: accept ? { status: "ACCEPTED", acceptedAt: now } : { status: "DECLINED" },
      });
      if (accept) {
        await tx.projectMember.create({
          data: { projectId: project.id, userId, projectPositionId: application.projectPositionId, role: "MEMBER" },
        });
        joinMessage = await createSystemMessage(tx, project.id, `${application.applicant.nickname}님이 팀에 합류했어요`);
      }
      const leaderMessage = {
        userId: project.leaderId,
        content: `${application.applicant.nickname}님이 「${title}」 ${application.projectPosition.position.name} 포지션 합류 제안을 ${accept ? "수락했어요. 새 팀원이 합류했어요!" : "거절했어요."}`,
      };
      return [leaderMessage, ...(await advanceSelection(tx, recruitmentId, now))];
    });
  } catch (err) {
    // 이미 이 프로젝트의 현재 팀원(부분 유니크 위반)
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      throw httpError(409, "이미 프로젝트 팀원입니다");
    }
    throw err;
  }
  await sendNotifications(messages, "합류 응답 알림 저장 실패");
  if (joinMessage) broadcastChatMessage(joinMessage);

  return toApplication(await prisma.application.findUniqueOrThrow({ where: { id }, select: applicationSelect }));
};

export const acceptOffer = (userId: string, id: string) => respondToOffer(userId, id, true);
export const declineOffer = (userId: string, id: string) => respondToOffer(userId, id, false);
