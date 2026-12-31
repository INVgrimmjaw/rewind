# Deploying the public demo to Google Cloud

This creates the demo that anyone can open, and removes it again. It costs money while it exists. Everything was tested without a Google account, but **it has not been deployed yet**, so the first time may need corrections. [What is not proven yet](milestone-7-results.md#not-proven-yet) lists where to expect them.

You need:

- A Google Cloud **project** that holds nothing else, linked to a **billing account**. You must be its owner, and may create budgets for the billing account.
- Rights to change this repository's settings, and the GitHub CLI, `gh`.
- Optional: a domain. Without one the demo is opened by its address, over plain HTTP.

## What it costs

An estimate for `europe-west1` in US dollars, made on 2026-12-31. Check it with [Google's calculator](https://cloud.google.com/products/calculator) first.

| What | Per hour |
|---|---|
| Cluster management: $0.10, which [Google's free tier](https://cloud.google.com/kubernetes-engine/pricing) covers for one zonal cluster per billing account | $0.00 |
| One `e2-highmem-2` machine | about $0.10, not confirmed |
| [Load balancer](https://cloud.google.com/load-balancing/pricing) | $0.025 |
| Disks and the machine's public address | about $0.01 |
| **While nobody searches** | **about $0.14, so about $3 a day** |
| Up to two spot `e2-standard-4` machines, only during searches and shortly after | about $0.05 each, not confirmed |

I could not open Google's price list for these machines, so those two numbers are from memory. Traffic, stored images and recordings add a little.

Terraform creates a budget before anything that costs money. Google then sends an email at 50%, 90% and 100% of `monthly_budget`, which is 20 in the currency of the billing account unless you change it. At $3 a day that is reached within a week. **A budget does not stop anything.** Only removing the demo does.

## 1. Create the cluster

Use [Cloud Shell](https://shell.cloud.google.com). It is signed in already and has Terraform, and its home directory keeps Terraform's state, which you need to remove everything later. Google deletes that directory after 120 days without use.

```sh
gcloud config set project YOUR-PROJECT
gcloud services enable cloudresourcemanager.googleapis.com serviceusage.googleapis.com

git clone https://github.com/INVgrimmjaw/rewind
cd rewind/deploy/terraform
cat > terraform.tfvars <<'END'
project         = "YOUR-PROJECT"
billing_account = "012345-6789AB-CDEF01"
# domain        = "rewind.example.com"
END
terraform init
terraform apply
```

Terraform 1.9 or later is needed. It lists what it will create, and waits for `yes`. All settings are in [variables.tf](../deploy/terraform/variables.tf). Git ignores `terraform.tfvars` and the state, so neither ends up in this public repository.

With a domain, create an A record for it that points to the output `address`.

## 2. Tell GitHub where it is

```sh
terraform output -json github_variables | jq -r 'to_entries[] | "\(.key)=\(.value)"' > ~/rewind.env
gh auth login
gh variable set --env-file ~/rewind.env --repo INVgrimmjaw/rewind
```

There is no key or password among them. GitHub's workflows sign in with a token that is made for each run, which Google accepts only from the `main` branch of this repository. The names do appear in the workflow's log, which is public.

## 3. Deploy

```sh
gh workflow run google-cloud.yml --repo INVgrimmjaw/rewind -f action=deploy
```

The workflow **Google Cloud** builds the image, publishes it, installs Rewind, waits until the internet can reach it, and prints the address. With a domain, Google needs up to an hour more for the certificate. Run it again to update the demo. Recordings and searches stay.

Then look at the demo as a visitor: open the recording from the demo shop, press **Find the cause**, and check that 4 messages are left. The first search takes a few minutes longer, because a machine has to start.

## What visitors can do

There are no accounts, so anyone with the address can use everything the web app offers.

| Risk | What limits it |
|---|---|
| Many searches | At most 5 unfinished, and 60 started per hour, for all visitors together. More are refused with an explanation |
| Many open pages | At most 100 follow a search live |
| Costs | At most 4 workers, on at most 2 spot machines |
| Reading something private | There is nothing private. All recordings are generated |
| Changing recordings | The web app cannot. The bucket is not public |
| Using a sandbox to reach other things | Sandboxes run only Rewind's own code. They cannot reach the internet, the main database or the bucket |

**What remains:** a visitor can cancel another visitor's search, and one visitor can use up the hourly limit for everyone. The limits are in [values-gke.yaml](../deploy/helm/rewind/values-gke.yaml).

## 4. Remove everything

In this order. The cluster makes a load balancer and disks that Terraform does not know, and they would stay and cost money.

```sh
gh workflow run google-cloud.yml --repo INVgrimmjaw/rewind -f action=remove
# Wait until it has succeeded. Then, in Cloud Shell:
cd ~/rewind/deploy/terraform
terraform destroy
```

Then check that nothing is left. Each of these should list nothing that belongs to Rewind:

```sh
gcloud container clusters list
gcloud compute instances list
gcloud compute disks list
gcloud compute addresses list
gcloud compute forwarding-rules list
gcloud storage buckets list --format="value(name)"
```

The surest way is to delete the whole project with `gcloud projects delete YOUR-PROJECT`, which is why it should hold nothing else.

To create everything again within 30 days, set another `github_pool` in `terraform.tfvars`. Google keeps the name of a deleted one for that long.
