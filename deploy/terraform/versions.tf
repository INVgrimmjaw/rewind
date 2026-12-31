terraform {
  required_version = ">= 1.9"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 8.12"
    }
  }
}

provider "google" {
  project = var.project
  region  = local.region
  zone    = var.zone

  # The budget service bills its own calls, so it needs to know the project.
  billing_project       = var.project
  user_project_override = true

  default_labels = { app = "rewind" }
}
