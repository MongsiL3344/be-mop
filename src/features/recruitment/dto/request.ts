import { z } from "zod";

// 앞뒤 공백 제거 후 1~100자(문자 수 기준, 이모지 1개 = 1자), 제어문자(줄바꿈·탭·NUL 등) 금지
const titleSchema = z
  .string()
  .trim()
  .refine((title) => {
    const length = [...title].length;
    return length >= 1 && length <= 100;
  }, "제목은 1자 이상 100자 이하여야 합니다")
  .refine((title) => !/\p{Cc}/u.test(title), "제목에 제어문자를 쓸 수 없습니다");

// 앞뒤 공백 제거 후 1~5000자(문자 수 기준), 줄바꿈·탭 외 제어문자 금지
const descriptionSchema = z
  .string()
  .trim()
  .refine((description) => {
    const length = [...description].length;
    return length >= 1 && length <= 5000;
  }, "본문은 1자 이상 5000자 이하여야 합니다")
  .refine((description) => !/[^\P{Cc}\n\t]/u.test(description), "본문에 줄바꿈·탭 외 제어문자를 쓸 수 없습니다");

// 1~10개. 같은 프로젝트 포지션 중복 금지. 남은 자리 이하인지는 서비스에서 검사
const positionsSchema = z
  .array(
    z.object({
      projectPositionId: z.uuid(),
      count: z.number().int().min(1),
    }),
  )
  .min(1)
  .max(10)
  .refine(
    (positions) => new Set(positions.map((p) => p.projectPositionId)).size === positions.length,
    "같은 포지션을 두 번 고를 수 없습니다",
  );

export const createRecruitmentSchema = z.object({
  projectId: z.uuid(),
  title: titleSchema,
  description: descriptionSchema,
  positions: positionsSchema,
});

export type CreateRecruitmentInput = z.infer<typeof createRecruitmentSchema>;

export const recruitmentIdParamSchema = z.object({
  id: z.uuid(),
});

// 공고 목록 조회. page는 1부터, 한 페이지 20개. projectId를 주면 그 프로젝트의 공고만
export const listRecruitmentsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  projectId: z.uuid().optional(),
});

export type ListRecruitmentsQuery = z.infer<typeof listRecruitmentsQuerySchema>;

// 공고 수정. 보낸 필드만 바꾸며 하나 이상 필요. positions를 보내면 모집 포지션 전체를 그 목록으로 바꾼다
export const updateRecruitmentSchema = z
  .object({
    title: titleSchema.optional(),
    description: descriptionSchema.optional(),
    positions: positionsSchema.optional(),
  })
  .refine(
    (input) => input.title !== undefined || input.description !== undefined || input.positions !== undefined,
    "수정할 항목이 없습니다",
  );

export type UpdateRecruitmentInput = z.infer<typeof updateRecruitmentSchema>;
