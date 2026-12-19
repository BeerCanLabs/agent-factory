# ============================================================================================
# Cloud Logging retention — Agent Factory GCP Landing Zone
# Default installs keep GCP's _Default bucket as-is (no extra resource, no plan diff).
# Enterprise raises ledger_retention_days above the 365-day default; this module then
# lengthens Cloud Logging retention to the same number of days.
# ============================================================================================

resource "google_logging_project_bucket_config" "default" {
  count          = var.ledger_retention_days > 365 ? 1 : 0
  project        = var.project_id
  location       = "global"
  bucket_id      = "_Default"
  retention_days = var.ledger_retention_days
}
