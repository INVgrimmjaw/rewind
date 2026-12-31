# The machines may pull images, and write logs and metrics. Nothing else.
resource "google_service_account" "machines" {
  account_id   = "rewind-machines"
  display_name = "Rewind's machines"

  depends_on = [google_project_service.this]
}

resource "google_project_iam_member" "machines" {
  project = var.project
  role    = "roles/container.defaultNodeServiceAccount"
  member  = google_service_account.machines.member
}

resource "google_container_cluster" "this" {
  name     = "rewind"
  location = var.zone # One zone, for which Google's free tier pays the management fee.

  network    = google_compute_network.this.id
  subnetwork = google_compute_subnetwork.this.id

  ip_allocation_policy {
    cluster_secondary_range_name  = "pods"
    services_secondary_range_name = "services"
  }

  # Enforces the NetworkPolicy of the sandboxes. Without it, GKE accepts the policy
  # and ignores it.
  datapath_provider = "ADVANCED_DATAPATH"

  # The policy names kube-dns, so DNS must be answered by it.
  dns_config {
    cluster_dns = "PLATFORM_DEFAULT"
  }
  addons_config {
    dns_cache_config {
      enabled = false
    }
  }

  workload_identity_config {
    workload_pool = "${var.project}.svc.id.goog"
  }

  # Reached by a name that asks Google who is calling, and not by an address that
  # anyone on the internet could try.
  control_plane_endpoints_config {
    dns_endpoint_config {
      allow_external_traffic = true
    }
    ip_endpoints_config {
      enabled = false
    }
  }

  release_channel {
    channel = "REGULAR"
  }

  # The two pools below replace the default one.
  remove_default_node_pool = true
  initial_node_count       = 1
  node_config {
    service_account = google_service_account.machines.email
  }

  # "terraform destroy" must be able to remove it.
  deletion_protection = false

  depends_on = [google_billing_budget.this, google_project_iam_member.machines]

  lifecycle {
    ignore_changes = [node_config]
  }
}

# Everything except replays, on one machine.
resource "google_container_node_pool" "main" {
  name       = "main"
  cluster    = google_container_cluster.this.id
  node_count = 1

  node_config {
    machine_type    = "e2-highmem-2" # Updates need room for a second copy of some pods.
    disk_type       = "pd-standard"
    disk_size_gb    = 50
    service_account = google_service_account.machines.email
    oauth_scopes    = ["https://www.googleapis.com/auth/cloud-platform"]

    workload_metadata_config {
      mode = "GKE_METADATA"
    }
    shielded_instance_config {
      enable_secure_boot = true
    }
  }
}

# Only replays, whose jobs are safe to repeat. Google may take a spot machine away
# at any time. The worker then hands its job back.
resource "google_container_node_pool" "sandboxes" {
  name               = "sandboxes"
  cluster            = google_container_cluster.this.id
  initial_node_count = 0

  autoscaling {
    total_min_node_count = 0
    total_max_node_count = var.sandbox_machines
  }

  node_config {
    machine_type    = "e2-standard-4"
    spot            = true
    disk_type       = "pd-standard"
    disk_size_gb    = 50
    service_account = google_service_account.machines.email
    oauth_scopes    = ["https://www.googleapis.com/auth/cloud-platform"]

    # As in deploy/helm/rewind/values-gke.yaml.
    labels = { "rewind/sandbox" = "true" }
    taint {
      key    = "rewind/sandbox"
      value  = "true"
      effect = "NO_SCHEDULE"
    }

    workload_metadata_config {
      mode = "GKE_METADATA"
    }
    shielded_instance_config {
      enable_secure_boot = true
    }
  }

  lifecycle {
    ignore_changes = [initial_node_count]
  }
}
