# Deploy Holonet on AWS

This workflow installs Bun, the Vite build, PostgreSQL 18, Redis/BullMQ, and Docker for hosted services on a dedicated Ubuntu EC2 instance. The default is `t3.medium` with a 60 GiB encrypted gp3 disk in `ap-south-1`. The CloudFormation stack provisions an Elastic IP, a public subnet and security group, operator-restricted SSH, and IMDSv2. Nginx serves the landing page, docs, GitHub sign-in, hosted service URLs, and webhooks over public HTTPS. Creating, deploying, or modifying services requires the operator credentials as well as a Holonet session. Certbot uses Cloudflare DNS-01 and reloads Nginx on renewal.

## One-time setup

1. Install AWS CLI v2 and sign in to the new AWS account with credentials that can manage CloudFormation, EC2 networking and key pairs, and read the public Ubuntu AMI parameter. [AWS CLI installation](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html)
2. Create or import an EC2 SSH key in the region you will deploy to. Set `SSH_PRIVATE_KEY` to the absolute private key path and `ADMIN_CIDR` to your public IPv4 followed by `/32`.
3. Create a Cloudflare API token limited to `hitanshu.xyz` with **Zone → Zone → Read** and **Zone → DNS → Edit**. Hostinger can remain the registrar. Cloudflare already serves the authoritative nameservers. [Cloudflare API tokens](https://developers.cloudflare.com/fundamentals/api/get-started/create-token/)
4. Register a GitHub OAuth app with homepage `https://holonet.hitanshu.xyz` and callback `https://holonet.hitanshu.xyz/api/auth/github/callback`. Set its client ID and secret in the private config. [GitHub OAuth app registration](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/creating-an-oauth-app)

A new key pair can be imported from your local SSH public key:

```sh
ssh-keygen -t ed25519 -f "$HOME/.ssh/holonet-deploy"
aws ec2 import-key-pair --region ap-south-1 --key-name holonet-deploy \
  --public-key-material "fileb://$HOME/.ssh/holonet-deploy.pub"
```

Load a passphrase-protected key into your SSH agent before running the script.

## Provision and publish

Run from a Linux checkout with Bash, Git, OpenSSH, Python 3, and curl.

```sh
git clone https://github.com/Indra55/holonet.git
cd holonet
cp deploy/aws/config.example deploy/aws/production.local
chmod 600 deploy/aws/production.local
${EDITOR:-nano} deploy/aws/production.local
```

Fill the blank values. Generate a unique operator password with `openssl rand -hex 16`. Use the config's hostnames when registering external callbacks.

```sh
./deploy/aws/deploy.sh plan deploy/aws/production.local
./deploy/aws/deploy.sh prepare deploy/aws/production.local
./deploy/aws/deploy.sh dns-plan deploy/aws/production.local
./deploy/aws/deploy.sh publish deploy/aws/production.local --replace-dns
./deploy/aws/deploy.sh verify deploy/aws/production.local
```

`plan` is optional and creates an unexecuted change set. `prepare` applies the stack, uploads the Git release, installs the services, and checks the new HTTPS origin directly using the configured hostname. You can run it again to deploy an update. It uses the committed checkout by default. Use `prepare deploy/aws/production.local --worktree` if you want to deploy local, uncommitted changes.

`publish` checks the origin again and then writes the selected Cloudflare DNS-only records for the console and `*.holonet.hitanshu.xyz`. `--replace-dns` authorizes replacing a conflicting address record and saves the old record settings beside your private config. Review `dns-plan` before using it. To roll back DNS, restore those exact records in Cloudflare and remove any newly created records you intend to withdraw. The broader `*.hitanshu.xyz` record is independent. Existing apps using it need their own migration or DNS entries. [Cloudflare wildcard DNS](https://developers.cloudflare.com/dns/manage-dns-records/reference/wildcard-dns-records/)

`verify` checks public DNS resolves to the stack's Elastic IP and then probes the application over TLS. `ssh` opens the configured EC2 host. Database data and secrets persist across application releases. CloudFormation retains the encrypted EBS volume on instance termination; it incurs storage charges until removed. The EC2 instance, storage, and public IP are billable AWS resources.

## Verify a real deployment

1. Open `https://holonet.hitanshu.xyz` and select **Sign in with GitHub**. Enter the operator credentials when prompted while creating the test service.
2. Create a **Static** service from a small public GitHub repo containing `index.html`. Leave both commands blank and choose a unique service name. A repository you own lets you test the push webhook too.
3. Wait for **Deployed** and load `https://<service>.holonet.hitanshu.xyz` in a private window. Inspect the deployment log to confirm the Git clone, Docker build, HTTP readiness, and route registration.
4. Confirm the repository webhook points to `https://holonet.hitanshu.xyz/api/webhooks/<service-id>`. Push a harmless HTML change and check the new deployment log and live page. GitHub requires access to manage repository hooks.
5. For other service runtimes, bind the app to `0.0.0.0` and the expected container port. Node/Next use 3000, Python 8000, Go 8080, and Static/React 80. The default clone path supports public HTTPS Git URLs. Private repository cloning requires a separate credential integration.

Holonet is an operator deployment service. Control plane credentials grant access to build and run repositories through the origin's Docker daemon. Only connect repositories and dependencies you trust.

## Data and migration

Run the backup on the origin:

```sh
sudo bash /opt/holonet/current/deploy/aws/backup.sh
```

The backup contains a validated PostgreSQL archive and generated application secrets. Copy it off the EC2 disk to encrypted storage. For a legacy origin, use PostgreSQL's `pg_dump -Fc` for the existing database and preserve its original JWT, session, encryption, and webhook secrets.

To restore, use a separate EC2 origin and a compatible PostgreSQL version. Import into an empty database with `pg_restore --exit-on-error --no-owner --no-privileges` as its database owner. Place the original secret values into `/etc/holonet-deploy/secrets.env` using the names in the fresh installation and keep the destination database password. Restart through `prepare` so the release receives those keys. Rebuild each service from its Git repository to recreate local images, containers, and Nginx routes. Recreate the GitHub hooks if their callback host or signing secrets changed. Redis queue state is specific to its origin. Drain it before migration and queue any outstanding builds on the destination.

```sh
sudo journalctl -u holonet -n 100 --no-pager
sudo systemctl status holonet certbot.timer
sudo certbot renew --cert-name holonet-production --dry-run
```
