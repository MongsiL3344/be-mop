-- AlterEnum
-- 새 enum 값은 추가한 트랜잭션 안에서 쓸 수 없으므로, 이 값을 조건으로 쓰는 인덱스는 다음 마이그레이션에서 만든다
ALTER TYPE "ApplicationStatus" ADD VALUE 'OFFERED';
ALTER TYPE "ApplicationStatus" ADD VALUE 'WAITLISTED';
ALTER TYPE "ApplicationStatus" ADD VALUE 'REJECTED';

-- AlterTable
ALTER TABLE "applications" ADD COLUMN     "offer_expires_at" TIMESTAMP(3),
ADD COLUMN     "offered_at" TIMESTAMP(3),
ADD COLUMN     "waitlist_rank" INTEGER;
