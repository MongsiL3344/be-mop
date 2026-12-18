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

// http(s) 주소만, 500자 이하. 0~5개, 같은 주소 중복 금지. 생략하면 빈 목록
const portfolioLinksSchema = z
  .array(z.string().trim().max(500).pipe(z.url({ protocol: /^https?$/, hostname: z.regexes.domain })))
  .max(5)
  .refine((links) => new Set(links).size === links.length, "같은 링크를 두 번 넣을 수 없습니다")
  .default([]);

export const createApplicationSchema = z.object({
  recruitmentId: z.uuid(),
  projectPositionId: z.uuid(),
  introduction: introductionSchema,
  portfolioLinks: portfolioLinksSchema,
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
