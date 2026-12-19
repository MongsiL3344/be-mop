import { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/db.js";
import { httpError } from "../../lib/errors.js";
import { assertProfileCompleted } from "../../lib/profile.js";
import { processExpiredOffers } from "../application/service.js";
import { createNotification } from "../../lib/notification.js";
import { byNameIgnoringCase } from "../../lib/sort.js";
import type { CreateRecruitmentInput, ListRecruitmentsQuery, UpdateRecruitmentInput } from "./dto/request.js";

const POSITION_NOT_IN_PROJECT = "프로젝트에 없는 포지션이 있습니다";
const RECRUITMENT_NOT_FOUND = "공고를 찾을 수 없습니다";

// 공고 목록 한 페이지의 개수
const PAGE_SIZE = 20;

// 공고 상세에 담는 필드. 등록 응답과 상세 조회 응답이 같은 형태
const recruitmentDetailSelect = {
  id: true,
  title: true,
  description: true,
  viewCount: true,
  bumpedAt: true,
  closedAt: true,
  selectionConfirmedAt: true,
  editedAt: true,
  createdAt: true,
  updatedAt: true,
  project: {
    select: {
      id: true,
      name: true,
      description: true,
      duration: true,
      meetingType: true,
      purpose: true,
      leader: { select: { id: true, nickname: true } },
      techStacks: { select: { techStack: { select: { id: true, name: true } } } },
    },
  },
  positions: {
    select: {
      count: true,
      projectPosition: { select: { id: true, position: { select: { name: true } } } },
    },
  },
} satisfies Prisma.RecruitmentSelect;

// 기술 스택 연결을 펼치고, 모집 포지션을 { projectPositionId, name, count }로 바꾼 뒤 둘 다 대소문자 무시 이름 오름차순으로 정렬한다
const toRecruitmentDetail = ({
  project: { techStacks, ...project },
  positions,
  ...recruitment
}: Prisma.RecruitmentGetPayload<{ select: typeof recruitmentDetailSelect }>) => ({
  ...recruitment,
  project: {
    ...project,
    techStacks: techStacks.map((link) => link.techStack).sort(byNameIgnoringCase),
  },
  positions: positions
    .map(({ count, projectPosition }) => ({
      projectPositionId: projectPosition.id,
      name: projectPosition.position.name,
      count,
    }))
    .sort(byNameIgnoringCase),
});

/**
 * 모집 포지션이 모두 프로젝트에 있고, 포지션별 모집 인원이 남은 자리 이하인지 검사한다(어기면 400).
 * 남은 자리 = 정원 − 현재 팀원 수 (수락 대기 중인 합류 제안은 합류 제안 기능이 생긴 뒤에 반영)
 */
const assertPositionsFit = async (projectId: string, positions: { projectPositionId: string; count: number }[]) => {
  // 프로젝트 포지션별 정원과 현재 팀원 수(나가지 않은 팀원)
  const projectPositions = await prisma.projectPosition.findMany({
    where: { projectId },
    select: { id: true, capacity: true, _count: { select: { members: { where: { leftAt: null } } } } },
  });
  const remainingById = new Map(projectPositions.map((p) => [p.id, p.capacity - p._count.members]));

  if (positions.some((p) => !remainingById.has(p.projectPositionId))) {
    throw httpError(400, POSITION_NOT_IN_PROJECT);
  }
  if (positions.some((p) => p.count > (remainingById.get(p.projectPositionId) ?? 0))) {
    throw httpError(400, "모집 인원이 남은 자리보다 많습니다");
  }
};

/**
 * 팀장이 자기 프로젝트에 공고를 등록한다. 열린 공고가 있으면 그 공고의 제출 지원서를 비활성으로 바꾸고 마감한 뒤 새 공고를 저장하며,
 * 팀 대화방이 없으면 만든다. 모두 하나의 트랜잭션이다.
 * 선발이 진행 중인(선발 확정 뒤 아직 마감 전) 공고가 있으면 합류 제안이 꼬이지 않도록 새 공고를 막는다.
 * 검사 순서: 프로젝트 존재(404) → 팀장 여부(403) → 프로필 미완성(403) → 선발 중인 공고(409) → 포지션 소속·모집 인원 상한(400) → 동시 등록 충돌(409)
 */
export const createRecruitment = async (
  userId: string,
  { projectId, title, description, positions }: CreateRecruitmentInput,
) => {
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { leaderId: true, deletedAt: true },
  });
  if (!project || project.deletedAt) throw httpError(404, "프로젝트를 찾을 수 없습니다");
  if (project.leaderId !== userId) throw httpError(403, "프로젝트 팀장만 공고를 등록할 수 있습니다");
  await assertProfileCompleted(userId);
  // 응답 기한이 지난 합류 제안을 먼저 정리한다(그 결과 선발이 끝나 마감됐으면 새 공고를 올릴 수 있다)
  await processExpiredOffers();
  const selecting = await prisma.recruitment.findFirst({
    where: { projectId, closedAt: null, deletedAt: null, selectionConfirmedAt: { not: null } },
    select: { id: true },
  });
  if (selecting) throw httpError(409, "선발이 진행 중인 공고가 있어 새 공고를 올릴 수 없습니다");

  await assertPositionsFit(projectId, positions);

  try {
    const recruitment = await prisma.$transaction(async (tx) => {
      // 기존 열린 공고의 제출 지원서는 더 이상 합격시킬 수 없으므로 비활성. 없으면 0건
      await tx.application.updateMany({
        where: {
          status: "SUBMITTED",
          recruitment: { projectId, closedAt: null, deletedAt: null, selectionConfirmedAt: null },
        },
        data: { status: "INACTIVE" },
      });
      // 기존 열린 공고 마감. 없으면 0건
      await tx.recruitment.updateMany({
        where: { projectId, closedAt: null, deletedAt: null, selectionConfirmedAt: null },
        data: { closedAt: new Date() },
      });
      // 팀 대화방은 프로젝트의 첫 공고를 올릴 때 생기고, 이후 공고에서는 그대로 쓴다
      await tx.chatRoom.upsert({ where: { projectId }, create: { projectId }, update: {} });
      return tx.recruitment.create({
        data: {
          projectId,
          title,
          description,
          positions: {
            create: positions.map(({ projectPositionId, count }) => ({ projectPositionId, count })),
          },
        },
        select: recruitmentDetailSelect,
      });
    });
    return toRecruitmentDetail(recruitment);
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError) {
      // 같은 프로젝트에 동시에 등록되어 열린 공고 부분 유니크 위반
      if (err.code === "P2002") throw httpError(409, "다른 공고 등록과 충돌했습니다. 다시 시도해 주세요");
      // 확인 뒤 저장 전에 프로젝트 포지션이 삭제되면 외래 키 위반
      if (err.code === "P2003") throw httpError(400, POSITION_NOT_IN_PROJECT);
    }
    throw err;
  }
};

/**
 * 공고 상세를 조회하고 조회 수를 1 올린다(DB에서 바로 증가). 마감된 공고도 조회되며, 삭제된 공고·없는 공고는 404.
 * 조회 수만 바뀌므로 updatedAt은 그대로다
 */
export const getRecruitment = async (id: string) => {
  // 응답 기한이 지난 합류 제안을 먼저 정리해 최신 선발 상태를 보여 준다
  await processExpiredOffers();
  try {
    const recruitment = await prisma.recruitment.update({
      where: { id, deletedAt: null },
      data: { viewCount: { increment: 1 } },
      select: recruitmentDetailSelect,
    });
    return toRecruitmentDetail(recruitment);
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2025") {
      throw httpError(404, RECRUITMENT_NOT_FOUND);
    }
    throw err;
  }
};

// 공고 목록에 담는 필드. 본문은 빼고, 프로젝트는 요약만
const recruitmentSummarySelect = {
  id: true,
  title: true,
  viewCount: true,
  bumpedAt: true,
  closedAt: true,
  selectionConfirmedAt: true,
  editedAt: true,
  createdAt: true,
  project: {
    select: {
      id: true,
      name: true,
      duration: true,
      meetingType: true,
      purpose: true,
      leader: { select: { id: true, nickname: true } },
    },
  },
  positions: {
    select: {
      count: true,
      projectPosition: { select: { id: true, position: { select: { name: true } } } },
    },
  },
} satisfies Prisma.RecruitmentSelect;

/**
 * 공고 목록을 최신순(끌올 시각 → 등록 시각 내림차순)으로 조회한다. 누구나 조회 가능하며 조회 수는 올리지 않는다.
 * 마감된 공고도 포함하고, 삭제된 공고와 삭제된 프로젝트의 공고는 뺀다
 */
export const listRecruitments = async ({ page, projectId }: ListRecruitmentsQuery) => {
  // 응답 기한이 지난 합류 제안을 먼저 정리해 최신 선발 상태를 보여 준다
  await processExpiredOffers();
  const where = {
    deletedAt: null,
    project: { deletedAt: null },
    ...(projectId ? { projectId } : {}),
  } satisfies Prisma.RecruitmentWhereInput;

  const [items, total] = await prisma.$transaction([
    prisma.recruitment.findMany({
      where,
      orderBy: [{ bumpedAt: "desc" }, { createdAt: "desc" }, { id: "desc" }],
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      select: recruitmentSummarySelect,
    }),
    prisma.recruitment.count({ where }),
  ]);

  return {
    items: items.map(({ positions, ...recruitment }) => ({
      ...recruitment,
      positions: positions
        .map(({ count, projectPosition }) => ({
          projectPositionId: projectPosition.id,
          name: projectPosition.position.name,
          count,
        }))
        .sort(byNameIgnoringCase),
    })),
    page,
    pageSize: PAGE_SIZE,
    total,
  };
};

/**
 * 수정·삭제 대상 공고를 찾고 팀장인지 확인한다.
 * 없는 공고·삭제된 공고·삭제된 프로젝트의 공고는 404, 팀장이 아니면 403
 */
const findOwnRecruitment = async (userId: string, id: string, forbiddenMessage: string) => {
  const recruitment = await prisma.recruitment.findFirst({
    where: { id, deletedAt: null, project: { deletedAt: null } },
    select: { projectId: true, closedAt: true, selectionConfirmedAt: true, project: { select: { leaderId: true } } },
  });
  if (!recruitment) throw httpError(404, RECRUITMENT_NOT_FOUND);
  if (recruitment.project.leaderId !== userId) throw httpError(403, forbiddenMessage);
  return recruitment;
};

/**
 * 팀장이 열린 공고의 제목·본문·모집 포지션을 수정한다. positions를 보내면 모집 포지션 전체를 바꾼다.
 * 검사 순서: 공고 존재(404) → 팀장 여부(403) → 마감 여부(409) → 포지션 소속·모집 인원 상한(400).
 * 조회 수는 올리지 않고 updatedAt·editedAt을 지금으로 바꾼다. 저장 뒤 제출 상태 지원자에게 수정 알림을 보낸다
 */
export const updateRecruitment = async (
  userId: string,
  id: string,
  { title, description, positions }: UpdateRecruitmentInput,
) => {
  const recruitment = await findOwnRecruitment(userId, id, "프로젝트 팀장만 공고를 수정할 수 있습니다");
  if (recruitment.closedAt) throw httpError(409, "마감된 공고는 수정할 수 없습니다");
  if (recruitment.selectionConfirmedAt) throw httpError(409, "선발을 확정한 공고는 수정할 수 없습니다");
  if (positions) await assertPositionsFit(recruitment.projectId, positions);

  const editedAt = new Date();
  let updated;
  try {
    updated = await prisma.$transaction(async (tx) => {
      if (positions) {
        await tx.recruitmentPosition.deleteMany({ where: { recruitmentId: id } });
        await tx.recruitmentPosition.createMany({
          data: positions.map(({ projectPositionId, count }) => ({ recruitmentId: id, projectPositionId, count })),
        });
      }
      // 확인 뒤 다른 요청이 마감·삭제했으면 0건 → 아래에서 409
      const { count } = await tx.recruitment.updateMany({
        where: { id, closedAt: null, deletedAt: null, selectionConfirmedAt: null },
        data: {
          ...(title !== undefined ? { title } : {}),
          ...(description !== undefined ? { description } : {}),
          updatedAt: editedAt,
          editedAt,
        },
      });
      if (count === 0) throw httpError(409, "마감된 공고는 수정할 수 없습니다");
      return tx.recruitment.findUniqueOrThrow({ where: { id }, select: recruitmentDetailSelect });
    });
  } catch (err) {
    // 확인 뒤 저장 전에 프로젝트 포지션이 삭제되면 외래 키 위반
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2003") {
      throw httpError(400, POSITION_NOT_IN_PROJECT);
    }
    throw err;
  }

  await notifyApplicantsOfEdit(
    id,
    updated.title,
    editedAt,
    updated.positions.map((p) => p.projectPosition.id),
  );
  return toRecruitmentDetail(updated);
};

/**
 * 공고가 수정되면, 수정 전에 제출해 아직 제출 상태인 지원자에게 알림을 보낸다(탈퇴한 사용자는 건너뜀).
 * 지원한 포지션이 수정으로 빠졌으면 그 사실을 알린다. 알림 저장이 실패해도 공고 수정은 성공으로 둔다
 */
const notifyApplicantsOfEdit = async (
  recruitmentId: string,
  title: string,
  editedAt: Date,
  positionIds: string[],
) => {
  const applications = await prisma.application.findMany({
    where: { recruitmentId, status: "SUBMITTED", createdAt: { lt: editedAt }, applicant: { deletedAt: null } },
    select: { applicantId: true, projectPosition: { select: { id: true, position: { select: { name: true } } } } },
  });
  const results = await Promise.allSettled(
    applications.map(({ applicantId, projectPosition }) =>
      createNotification(
        applicantId,
        positionIds.includes(projectPosition.id)
          ? `지원한 「${title}」 공고가 수정됐어요. 바뀐 내용을 확인하고 한 번 더 지원할 수 있어요.`
          : `지원한 「${title}」 공고에서 '${projectPosition.position.name}' 모집이 빠졌어요. 다른 포지션으로 다시 지원할 수 있어요.`,
      ),
    ),
  );
  for (const result of results) {
    if (result.status === "rejected") console.error("공고 수정 알림 저장 실패", result.reason);
  }
};

/**
 * 팀장이 공고를 삭제한다(deletedAt 기록, 데이터는 남김). 마감된 공고도 삭제할 수 있지만, 선발이 진행 중인(선발 확정 뒤 마감 전) 공고는 막는다.
 * 검사 순서: 공고 존재(404) → 팀장 여부(403) → 선발 중(409). 제출 상태 지원서는 비활성으로 바꾸며, 삭제와 하나의 트랜잭션이다
 */
export const deleteRecruitment = async (userId: string, id: string) => {
  const recruitment = await findOwnRecruitment(userId, id, "프로젝트 팀장만 공고를 삭제할 수 있습니다");
  if (recruitment.selectionConfirmedAt && !recruitment.closedAt) {
    throw httpError(409, "선발이 진행 중인 공고는 삭제할 수 없습니다");
  }
  await prisma.$transaction(async (tx) => {
    // 확인 뒤 다른 요청이 먼저 삭제했거나 선발을 확정했으면 0건 → 다시 확인해 404 또는 409(트랜잭션 취소)
    const { count } = await tx.recruitment.updateMany({
      where: { id, deletedAt: null, OR: [{ selectionConfirmedAt: null }, { closedAt: { not: null } }] },
      data: { deletedAt: new Date() },
    });
    if (count === 0) {
      const current = await tx.recruitment.findUnique({ where: { id }, select: { deletedAt: true } });
      if (!current || current.deletedAt) throw httpError(404, RECRUITMENT_NOT_FOUND);
      throw httpError(409, "선발이 진행 중인 공고는 삭제할 수 없습니다");
    }
    await tx.application.updateMany({
      where: { recruitmentId: id, status: "SUBMITTED" },
      data: { status: "INACTIVE" },
    });
  });
};

/**
 * 팀장 본인이 올린 공고 기록을 최신순으로 조회한다. 마감·삭제(취소)된 공고도 기록으로 남는다.
 * 상태: OPEN(모집 중) / SELECTING(선발 중 = 선발 확정 뒤 마감 전) / CLOSED(마감) / CANCELED(취소됨 = 공고나 프로젝트가 삭제됨)
 */
export const listMyRecruitments = async (userId: string) => {
  // 응답 기한이 지난 합류 제안을 먼저 정리해 최신 선발 상태를 보여 준다
  await processExpiredOffers();
  const rows = await prisma.recruitment.findMany({
    where: { project: { leaderId: userId } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: {
      id: true,
      title: true,
      createdAt: true,
      closedAt: true,
      selectionConfirmedAt: true,
      deletedAt: true,
      project: { select: { id: true, name: true, deletedAt: true } },
    },
  });
  const statusOf = (row: (typeof rows)[number]) => {
    if (row.deletedAt || row.project.deletedAt) return "CANCELED";
    if (row.closedAt) return "CLOSED";
    return row.selectionConfirmedAt ? "SELECTING" : "OPEN";
  };
  return {
    items: rows.map((row) => ({
      id: row.id,
      title: row.title,
      createdAt: row.createdAt,
      closedAt: row.closedAt,
      selectionConfirmedAt: row.selectionConfirmedAt,
      deletedAt: row.deletedAt,
      project: { id: row.project.id, name: row.project.name },
      status: statusOf(row),
    })),
  };
};
