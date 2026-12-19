-- CreateEnum
CREATE TYPE "ApplicationStatus" AS ENUM ('SUBMITTED', 'ACCEPTED', 'INACTIVE', 'REPLACED');

-- CreateTable
CREATE TABLE "applications" (
    "id" TEXT NOT NULL,
    "recruitment_id" TEXT NOT NULL,
    "project_position_id" TEXT NOT NULL,
    "applicant_id" TEXT NOT NULL,
    "introduction" TEXT NOT NULL,
    "portfolio_links" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "status" "ApplicationStatus" NOT NULL DEFAULT 'SUBMITTED',
    "accepted_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "applications_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "applications_recruitment_id_created_at_idx" ON "applications"("recruitment_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "applications_applicant_id_created_at_idx" ON "applications"("applicant_id", "created_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "applications_recruitment_id_applicant_id_key" ON "applications"("recruitment_id", "applicant_id") WHERE ("status" = 'SUBMITTED');

-- AddForeignKey
ALTER TABLE "applications" ADD CONSTRAINT "applications_recruitment_id_fkey" FOREIGN KEY ("recruitment_id") REFERENCES "recruitments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "applications" ADD CONSTRAINT "applications_project_position_id_fkey" FOREIGN KEY ("project_position_id") REFERENCES "project_positions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "applications" ADD CONSTRAINT "applications_applicant_id_fkey" FOREIGN KEY ("applicant_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
