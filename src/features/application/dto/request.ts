import { z } from "zod";

// 앞뒤 공백 제거 후 1~2000자(문자 수 기준), 줄바꿈·탭 외 제어문자 금지
const introductionSchema = z
  .string()
  .trim()
  .refine((introduction) => {
    const length = [...introduction].length;
    return length >= 1 && length <= 2000;
  }, "자기소개는 1자 이상 2000자 이하여야 합니다")
  .refine((introduction) => !/[^\P{Cc}\n\t]/u.test(introduction), "자기소개에 줄바꿈·탭 외 제어문자를 쓸 수 없습니다");

export const createApplicationSchema = z.object({
  recruitmentId: z.uuid(),
  projectPositionId: z.uuid(),
  introduction: introductionSchema,
});

export type CreateApplicationInput = z.infer<typeof createApplicationSchema>;

// 내 지원 내역. recruitmentId를 주면 그 공고에 낸 지원서만
export const listMyApplicationsQuerySchema = z.object({
  recruitmentId: z.uuid().optional(),
});

export type ListMyApplicationsQuery = z.infer<typeof listMyApplicationsQuerySchema>;

export const applicationIdParamSchema = z.object({
  id: z.uuid(),
});

// 선발 확정. 포지션별로 합격자(offers)와 예비 합격자(waitlist, 배열 순서가 예비 번호)를 지원서 id로 보낸다.
// 같은 포지션을 두 번 쓰거나 같은 지원서를 두 번 고를 수 없다. 인원 상한은 서비스에서 검사
export const confirmSelectionSchema = z.object({
  positions: z
    .array(
      z.object({
        projectPositionId: z.uuid(),
        offers: z.array(z.uuid()).max(20).default([]),
        waitlist: z.array(z.uuid()).max(60).default([]),
      }),
    )
    .min(1)
    .max(10)
    .refine(
      (positions) => new Set(positions.map((p) => p.projectPositionId)).size === positions.length,
      "같은 포지션을 두 번 쓸 수 없습니다",
    )
    .refine((positions) => {
      const ids = positions.flatMap((p) => [...p.offers, ...p.waitlist]);
      return new Set(ids).size === ids.length;
    }, "같은 지원서를 두 번 고를 수 없습니다"),
});

export type ConfirmSelectionInput = z.infer<typeof confirmSelectionSchema>;
