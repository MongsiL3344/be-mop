import { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/db.js";
import { httpError } from "../../lib/errors.js";
import type { CreateApplicationInput, ListMyApplicationsQuery } from "./dto/request.js";

const RECRUITMENT_NOT_FOUND = "공고를 찾을 수 없습니다";
const ALREADY_APPLIED = "이미 지원한 공고입니다";

// 지원서 응답에 담는 필드. 제출 응답과 내 지원 내역의 항목이 같은 형태
const applicationSelect = {
  id: true,
  introduction: true,
  portfolioLinks: true,
  status: true,
  acceptedAt: true,
  createdAt: true,
  projectPosition: { select: { id: true, position: { select: { name: true } } } },
  recruitment: {
    select: {
      id: true,
      title: true,
      closedAt: true,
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
 * - canReapply: 제출 상태이고, 공고가 열려 있고, 지원한 뒤 공고가 수정됨 → 한 번 더 지원할 수 있음
 */
const toApplication = ({ projectPosition, recruitment, ...application }: ApplicationRow) => {
  const { editedAt, closedAt, deletedAt, project, positions } = recruitment;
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
      editedAt,
      deleted,
      project: { id: project.id, name: project.name },
    },
    editedAfterApply,
    positionRemoved: submitted && !positions.some((p) => p.projectPositionId === projectPosition.id),
    canReapply: submitted && editedAfterApply && closedAt === null && !deleted,
  };
};

/**
 * 공고에 지원한다. 공고당 1인 1개이며, 내 지원서가 모두 공고의 마지막 수정(editedAt) 전에 제출됐으면 한 번 더 지원할 수 있다.
 * 다시 지원하면 이전 제출 지원서는 REPLACED가 되고, 둘은 하나의 트랜잭션이다.
 * 검사 순서: 공고 존재(404) → 마감(409) → 프로젝트 팀원 여부(403) → 모집 포지션(400) → 이미 지원(409)
 */
export const createApplication = async (
  userId: string,
  { recruitmentId, projectPositionId, introduction, portfolioLinks }: CreateApplicationInput,
) => {
  const recruitment = await prisma.recruitment.findFirst({
    where: { id: recruitmentId, deletedAt: null, project: { deletedAt: null } },
    select: { projectId: true, closedAt: true, editedAt: true, positions: { select: { projectPositionId: true } } },
  });
  if (!recruitment) throw httpError(404, RECRUITMENT_NOT_FOUND);
  if (recruitment.closedAt) throw httpError(409, "마감된 공고에는 지원할 수 없습니다");

  // 팀장을 포함해 지금 프로젝트에 있는 팀원은 지원할 수 없다
  const member = await prisma.projectMember.findFirst({
    where: { projectId: recruitment.projectId, userId, leftAt: null },
    select: { id: true },
  });
  if (member) throw httpError(403, "프로젝트 팀원은 지원할 수 없습니다");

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
        data: { recruitmentId, projectPositionId, applicantId: userId, introduction, portfolioLinks, createdAt: new Date() },
        select: applicationSelect,
      });
    });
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
 * 내 지원 내역을 최신순으로 조회한다. 모든 상태(대체됨·비활성 포함)와 삭제된 공고의 지원서도 본인에게는 보인다
 */
export const listMyApplications = async (userId: string, { recruitmentId }: ListMyApplicationsQuery) => {
  const rows = await prisma.application.findMany({
    where: { applicantId: userId, ...(recruitmentId ? { recruitmentId } : {}) },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: applicationSelect,
  });
  return { items: rows.map(toApplication) };
};
