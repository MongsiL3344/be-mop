import { z } from "zod";

export const MESSAGE_MAX = 1000;

// 보낼 수 있는 글자: 한글(완성형·자음·모음), 영어, 숫자, 키보드 기호(ASCII), 띄어쓰기, 줄바꿈. 이모지와 그 밖의 문자는 거부
const ALLOWED_MESSAGE = /^[가-힣ㄱ-ㅎㅏ-ㅣA-Za-z0-9 \n!-/:-@[-`{-~]*$/;

export const chatRoomParamSchema = z.object({
  id: z.uuid(),
});

// 메시지 목록: before(이 메시지보다 이전)부터 limit개(1~100, 기본 50)
export const listMessagesQuerySchema = z.object({
  before: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export type ListMessagesQuery = z.infer<typeof listMessagesQuerySchema>;

// 메시지 내용: 줄바꿈은 \n으로 맞추고 앞뒤 공백을 지운 뒤 1~1000자(문자 수 기준)
export const sendMessageSchema = z.object({
  content: z
    .string()
    .transform((content) => content.replace(/\r\n?/g, "\n").trim())
    .refine((content) => {
      const length = [...content].length;
      return length >= 1 && length <= MESSAGE_MAX;
    }, `메시지는 1자 이상 ${MESSAGE_MAX}자 이하여야 합니다`)
    .refine((content) => ALLOWED_MESSAGE.test(content), "한글, 영어, 숫자, 기호만 보낼 수 있습니다"),
});

export type SendMessageInput = z.infer<typeof sendMessageSchema>;

// 실시간 통로에서 대화방에 들어갈 때 보내는 대화방 id
export const joinRoomSchema = z.uuid();
