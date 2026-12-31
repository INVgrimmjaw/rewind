output "address" {
  description = "The public address. A domain's A record must point here."
  value       = google_compute_global_address.this.address
}

output "url" {
  description = "Where the demo will be."
  value       = var.domain == "" ? "http://${google_compute_global_address.this.address}" : "https://${var.domain}"
}

output "github_variables" {
  description = "Settings for the workflow \"Google Cloud\". None of them is secret. docs/deploying.md shows how to copy them."
  value = merge(
    {
      GCP_PROJECT            = var.project
      GCP_ZONE               = var.zone
      GCP_IMAGE_REPOSITORY   = "${google_artifact_registry_repository.this.location}-docker.pkg.dev/${var.project}/${google_artifact_registry_repository.this.repository_id}/rewind"
      GCP_RECORDINGS_BUCKET  = google_storage_bucket.recordings.name
      GCP_ADDRESS            = google_compute_global_address.this.address
      GCP_ADDRESS_NAME       = google_compute_global_address.this.name
      GCP_IDENTITY_PROVIDER  = google_iam_workload_identity_pool_provider.github.name
      GCP_PUBLISHER          = google_service_account.publisher.email
      GCP_DEPLOYER           = google_service_account.deployer.email
    },
    # GitHub refuses an empty variable.
    var.domain == "" ? {} : { GCP_HOST = var.domain },
  )
}
