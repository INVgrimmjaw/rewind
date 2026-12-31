locals {
  region = join("-", slice(split("-", var.zone), 0, 2))

  services = toset([
    "artifactregistry.googleapis.com",
    "billingbudgets.googleapis.com",
    "cloudresourcemanager.googleapis.com",
    "compute.googleapis.com",
    "container.googleapis.com",
    "iam.googleapis.com",
    "iamcredentials.googleapis.com",
    "storage.googleapis.com",
    "sts.googleapis.com",
  ])

  # Kubernetes service accounts are identities of their own in Google Cloud, so no
  # key exists that could leak.
  pod_identity = "principal://iam.googleapis.com/projects/${data.google_project.this.number}/locations/global/workloadIdentityPools/${var.project}.svc.id.goog/subject/ns/rewind/sa"
}

data "google_project" "this" {
  project_id = var.project
}

resource "google_project_service" "this" {
  for_each = local.services

  service = each.key
  # Something else in the project may use it.
  disable_on_destroy = false
}

# Exists before anything that costs money.
resource "google_billing_budget" "this" {
  billing_account = var.billing_account
  display_name    = "rewind"

  budget_filter {
    projects = ["projects/${data.google_project.this.number}"]
  }

  amount {
    specified_amount {
      units = tostring(var.monthly_budget)
    }
  }

  dynamic "threshold_rules" {
    for_each = [0.5, 0.9, 1.0]
    content {
      threshold_percent = threshold_rules.value
    }
  }

  depends_on = [google_project_service.this]
}

resource "google_compute_network" "this" {
  name                    = "rewind"
  auto_create_subnetworks = false

  depends_on = [google_billing_budget.this]
}

resource "google_compute_subnetwork" "this" {
  name                     = "rewind"
  region                   = local.region
  network                  = google_compute_network.this.id
  ip_cidr_range            = "10.0.0.0/24"
  private_ip_google_access = true

  secondary_ip_range {
    range_name    = "pods"
    ip_cidr_range = "10.4.0.0/16"
  }

  secondary_ip_range {
    range_name    = "services"
    ip_cidr_range = "10.8.0.0/20"
  }
}

# The public address of the demo.
resource "google_compute_global_address" "this" {
  name = "rewind"

  depends_on = [google_billing_budget.this]
}
