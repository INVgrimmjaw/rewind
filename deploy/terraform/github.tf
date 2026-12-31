# GitHub Actions signs in with a token that GitHub issues for each run. There is no
# key to store in GitHub.
resource "google_iam_workload_identity_pool" "github" {
  workload_identity_pool_id = "rewind-github"

  depends_on = [google_project_service.this]
}

resource "google_iam_workload_identity_pool_provider" "github" {
  workload_identity_pool_id          = google_iam_workload_identity_pool.github.workload_identity_pool_id
  workload_identity_pool_provider_id = "actions"

  attribute_mapping = {
    "google.subject"       = "assertion.sub"
    "attribute.repository" = "assertion.repository"
  }
  # Without this, any repository on GitHub could ask for a token.
  attribute_condition = "assertion.repository == '${var.github_repository}' && assertion.ref == 'refs/heads/main'"

  oidc {
    issuer_uri = "https://token.actions.githubusercontent.com"
  }
}

locals {
  workflows = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.github.name}/attribute.repository/${var.github_repository}"
}

# Two accounts, so that the job that builds the image cannot touch the cluster.
resource "google_service_account" "publisher" {
  account_id   = "rewind-publisher"
  display_name = "Publishes Rewind's image"

  depends_on = [google_project_service.this]
}

resource "google_service_account" "deployer" {
  account_id   = "rewind-deployer"
  display_name = "Installs Rewind in the cluster"

  depends_on = [google_project_service.this]
}

resource "google_service_account_iam_member" "github" {
  for_each = {
    publisher = google_service_account.publisher.name
    deployer  = google_service_account.deployer.name
  }

  service_account_id = each.value
  role               = "roles/iam.workloadIdentityUser"
  member             = local.workflows
}

resource "google_artifact_registry_repository_iam_member" "publisher" {
  repository = google_artifact_registry_repository.this.name
  location   = google_artifact_registry_repository.this.location
  role       = "roles/artifactregistry.writer"
  member     = google_service_account.publisher.member
}

# KEDA brings roles for the whole cluster, and only an administrator may create those.
resource "google_project_iam_member" "deployer" {
  project = var.project
  role    = "roles/container.admin"
  member  = google_service_account.deployer.member
}
