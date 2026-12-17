-- AlterTable
ALTER TABLE "build_artifacts"
  ADD COLUMN "local_image_id" TEXT,
  ADD COLUMN "archive_checksum" TEXT,
  ADD COLUMN "smoke_test_status" TEXT,
  ADD COLUMN "smoke_test_http_status" INTEGER,
  ADD COLUMN "smoke_test_checked_at" TIMESTAMP(3),
  ADD COLUMN "smoke_test_summary" TEXT;

-- AlterTable
ALTER TABLE "vulnerability_scan_results"
  ADD COLUMN "db_updated_at" TIMESTAMP(3),
  ADD COLUMN "db_freshness" TEXT;
