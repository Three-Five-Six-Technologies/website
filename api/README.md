# Contact form API

The website's "Send message" form posts to an Azure Function, which emails the
message to sales@ or support@ (support topic goes to support@, everything else
to sales@). Hitting **Reply** on that email answers the customer directly.

- Code: `src/functions/contact.js`
- Deploys automatically: any push to `main` that touches `api/` runs
  `.github/workflows/deploy-api.yml`. Nothing to install locally; edit on
  github.com or any computer and merge.
- Azure: resource group `rg-website` (West US 2), function app
  `func-threefivesix-contact` on the Flex Consumption plan, logs in
  Application Insights `appi-website`.
- Sending uses the function app's managed identity through Microsoft Graph.
  Exchange Online RBAC limits it to sending from sales@ and support@ only.
  No passwords or secrets are stored anywhere.
- One-time setup (already done once): `setup/setup.sh` in Azure Cloud Shell.
  Safe to re-run.

To change where a topic goes, edit `TOPICS` in `contact.js`. To add another
sending mailbox, add it to the Exchange scope "Website contact form mailboxes"
(and to `MAILBOXES` in `setup/setup.sh`).

# Delivery route planner API

Backs https://threefivesixtech.com/route (code in `src/functions/route.js`).
Drivers with an access code upload photos of delivery tickets; Claude reads
them, and Google's Routes API returns the fastest stop order with live traffic.

- `POST /api/route-check`, `/api/route-read`, `/api/route-plan`, website origin only.
- Access codes live in the `ROUTE_ACCESS_CODES` app setting (comma separated).
  Add or remove one by editing that setting; no deploy needed.
- Every call adds its cost to a monthly total in the `routeusage` table, and the
  planner pauses itself at `ROUTE_MONTHLY_CAP_USD` until the 1st of next month.
- Photos are sent to Claude and discarded; nothing about a route is stored on
  the server. Recent routes are kept only in the driver's own browser.
- One-time setup: `setup/route-setup.sh` in Azure Cloud Shell. It asks for the
  Claude and Google keys (typed there, never committed) and the codes.

## Delivery records (proof photos and signatures)

- When the driver marks a stop delivered on /route, the stop's details, proof photo
  and signature are saved: details in table `deliveries`, images in the private blob
  container `deliveryproof` (same storage account as `ROUTE_STORAGE`).
- /route/orders searches them by name, address, phone or order number. It uses the
  same access codes as the planner; there is also a demo with made-up orders.
- `route-cleanup` runs daily and deletes records and images older than
  `ROUTE_KEEP_DAYS` (default 365).
