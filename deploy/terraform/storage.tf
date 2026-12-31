resource "google_storage_bucket" "recordings" {
  name     = "${var.project}-rewind-recordings"
  location = upper(local.region)

  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"

  lifecycle_rule {
    condition {
      age = 30
    }
    action {
      type = "Delete"
    }
  }

  # Deleted means deleted, and "terraform destroy" does not stop at a full bucket.
  soft_delete_policy {
    retention_duration_seconds = 0
  }
  force_destroy = true

  depends_on = [google_billing_budget.this]
}

# The recordings server reads, and offers what it reads to the sandboxes.
resource "google_storage_bucket_iam_member" "read" {
  bucket = google_storage_bucket.recordings.name
  role   = "roles/storage.objectViewer"
  member = "${local.pod_identity}/recordings"

  # The identity exists only once the cluster does.
  depends_on = [google_container_cluster.this]
}

# The recorder adds files. It cannot read, replace or delete any.
resource "google_storage_bucket_iam_member" "create" {
  bucket = google_storage_bucket.recordings.name
  role   = "roles/storage.objectCreator"
  member = "${local.pod_identity}/recorder"

  depends_on = [google_container_cluster.this]
}

resource "google_artifact_registry_repository" "this" {
  repository_id = "rewind"
  location      = local.region
  format        = "DOCKER"

  cleanup_policies {
    id     = "keep-the-last-five"
    action = "KEEP"
    most_recent_versions {
      keep_count = 5
    }
  }
  cleanup_policies {
    id     = "delete-the-rest"
    action = "DELETE"
    condition {
      older_than = "86400s"
    }
  }

  depends_on = [google_billing_budget.this]
}

resource "google_artifact_registry_repository_iam_member" "machines" {
  repository = google_artifact_registry_repository.this.name
  location   = google_artifact_registry_repository.this.location
  role       = "roles/artifactregistry.reader"
  member     = google_service_account.machines.member
}
