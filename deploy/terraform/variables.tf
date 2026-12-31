variable "project" {
  description = "ID of an existing Google Cloud project with billing. Use one that holds nothing else."
  type        = string
}

variable "billing_account" {
  description = "ID of the project's billing account, such as 012345-6789AB-CDEF01."
  type        = string

  validation {
    condition     = can(regex("^[0-9A-F]{6}-[0-9A-F]{6}-[0-9A-F]{6}$", var.billing_account))
    error_message = "A billing account looks like 012345-6789AB-CDEF01."
  }
}

variable "monthly_budget" {
  description = "Google sends an email at 50%, 90% and 100% of this amount, in the currency of the billing account. It does not stop anything."
  type        = number
  default     = 20

  validation {
    condition     = var.monthly_budget >= 1 && floor(var.monthly_budget) == var.monthly_budget
    error_message = "Give a whole number of 1 or more."
  }
}

variable "zone" {
  description = "Where everything runs."
  type        = string
  default     = "europe-west1-b"
}

variable "domain" {
  description = "Host name of the demo, such as rewind.example.com. Point it to the output \"address\". Without one, the demo is opened by its address, over HTTP."
  type        = string
  default     = ""
}

variable "github_repository" {
  description = "The only repository whose workflows may publish images and deploy, from its main branch."
  type        = string
  default     = "INVgrimmjaw/rewind"
}

variable "github_pool" {
  description = "Name of the identity pool that GitHub signs in to. Google keeps the name of a deleted one for 30 days, so give another to create everything again sooner."
  type        = string
  default     = "rewind-github"
}

variable "sandbox_machines" {
  description = "The most spot machines for replays. There are none while nothing is searched."
  type        = number
  default     = 2
}
