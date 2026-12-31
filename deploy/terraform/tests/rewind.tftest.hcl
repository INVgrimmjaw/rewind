# Plans everything with a stand-in for Google Cloud.
mock_provider "google" {
  mock_data "google_project" {
    defaults = {
      number = "123456789"
    }
  }
  # Other resources check the form of these.
  mock_resource "google_service_account" {
    defaults = {
      name   = "projects/my-project/serviceAccounts/example@my-project.iam.gserviceaccount.com"
      email  = "example@my-project.iam.gserviceaccount.com"
      member = "serviceAccount:example@my-project.iam.gserviceaccount.com"
    }
  }
}

variables {
  project         = "my-project"
  billing_account = "012345-6789AB-CDEF01"
}

run "cluster" {
  command = plan

  assert {
    condition     = google_container_cluster.this.location == "europe-west1-b"
    error_message = "The cluster must be in one zone. Google's free tier does not cover a regional one."
  }
  assert {
    condition     = google_container_cluster.this.datapath_provider == "ADVANCED_DATAPATH"
    error_message = "Without this, nothing enforces the NetworkPolicy of the sandboxes."
  }
  assert {
    condition     = google_container_cluster.this.control_plane_endpoints_config[0].ip_endpoints_config[0].enabled == false
    error_message = "The control plane must not have a public address."
  }
  assert {
    condition     = google_container_cluster.this.deletion_protection == false
    error_message = "terraform destroy must be able to remove the cluster."
  }
}

run "only_sandboxes_are_on_spot_machines" {
  command = plan

  assert {
    condition     = google_container_node_pool.sandboxes.node_config[0].spot == true && google_container_node_pool.main.node_config[0].spot != true
    error_message = "Databases and queues must not be on machines that Google can take away."
  }
  assert {
    condition     = google_container_node_pool.sandboxes.autoscaling[0].total_min_node_count == 0
    error_message = "Without searches there must be no machine for replays."
  }
  assert {
    condition     = google_container_node_pool.sandboxes.node_config[0].taint[0].key == "rewind/sandbox" && google_container_node_pool.sandboxes.node_config[0].labels["rewind/sandbox"] == "true"
    error_message = "The names must match values-gke.yaml."
  }
}

run "recordings" {
  command = plan

  assert {
    condition     = one([for rule in google_storage_bucket.recordings.lifecycle_rule : one(rule.condition).age if one(rule.action).type == "Delete"]) == 30
    error_message = "Recordings must be deleted after 30 days."
  }
  assert {
    condition     = google_storage_bucket.recordings.public_access_prevention == "enforced" && google_storage_bucket.recordings.uniform_bucket_level_access
    error_message = "The bucket must never become public."
  }
  assert {
    condition     = google_storage_bucket.recordings.force_destroy
    error_message = "terraform destroy must be able to remove a bucket with files."
  }
  assert {
    condition     = google_storage_bucket_iam_member.read.role == "roles/storage.objectViewer" && endswith(google_storage_bucket_iam_member.read.member, "/subject/ns/rewind/sa/recordings")
    error_message = "Only the recordings server may read."
  }
  assert {
    condition     = google_storage_bucket_iam_member.create.role == "roles/storage.objectCreator" && endswith(google_storage_bucket_iam_member.create.member, "/subject/ns/rewind/sa/recorder")
    error_message = "Only the recorder may add files, and it may do nothing else."
  }
}

run "github" {
  command = plan

  assert {
    condition     = google_iam_workload_identity_pool_provider.github.attribute_condition == "assertion.repository == 'INVgrimmjaw/rewind' && assertion.ref == 'refs/heads/main'"
    error_message = "Only this repository's main branch may sign in."
  }
  assert {
    condition     = google_project_iam_member.deployer.role == "roles/container.admin" && google_artifact_registry_repository_iam_member.publisher.role == "roles/artifactregistry.writer"
    error_message = "Each account may do only its own part."
  }
}

run "budget" {
  command = plan

  assert {
    condition     = google_billing_budget.this.amount[0].specified_amount[0].units == "20" && length(google_billing_budget.this.threshold_rules) == 3
    error_message = "There must be a budget with three alerts."
  }
}

run "refuses_a_wrong_billing_account" {
  command = plan

  variables {
    billing_account = "my account"
  }

  expect_failures = [var.billing_account]
}

run "outputs" {
  # The address is known only after "apply", which here also creates nothing.
  command = apply

  assert {
    condition     = output.github_variables.GCP_IMAGE_REPOSITORY == "europe-west1-docker.pkg.dev/my-project/rewind/rewind"
    error_message = "This is where the workflow pushes the image."
  }
  assert {
    condition     = !contains(keys(output.github_variables), "GCP_HOST") && startswith(output.url, "http://")
    error_message = "Without a domain there is no host name."
  }
}
