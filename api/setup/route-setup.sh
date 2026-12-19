#!/usr/bin/env bash
# One-time setup for the delivery route planner (threefivesixtech.com/route).
# Run in Azure Cloud Shell (Bash) at https://shell.azure.com, signed in to the
# Three Five Six business tenant. Safe to re-run; it only updates app settings.
#
# It asks for three things (typed here, never pasted into chat or committed):
#   1. Your Claude API key            (console.anthropic.com > API keys)
#   2. Your Google Maps API key       (Google Cloud > APIs & Services > Credentials,
#                                      with the Routes API enabled)
#   3. One or more access codes       (comma separated, e.g. brother2026,shopB)
# and sets the monthly spending cap. The planner pauses itself at the cap.
set -euo pipefail

RG=rg-website
APP=func-threefivesix-contact
CAP_DEFAULT=10

say() { printf '\n\033[1;32m==> %s\033[0m\n' "$*"; }
trap 'echo -e "\n\033[1;31mSetup stopped at line $LINENO. Paste the output above to Claude (it never shows your keys).\033[0m"' ERR

SA=$(az storage account list -g "$RG" --query "[0].name" -o tsv)
[ -n "$SA" ] || { echo "No storage account in $RG. Run setup.sh first."; exit 1; }
CONN=$(az storage account show-connection-string -n "$SA" -g "$RG" --query connectionString -o tsv)

say "Keys (what you type is hidden)"
read -rsp "Claude API key: " ANTHROPIC; echo
read -rsp "Google Maps API key: " GOOGLE; echo
read -rp  "Access codes, comma separated: " CODES
read -rp  "Monthly cap in USD [$CAP_DEFAULT]: " CAP; CAP=${CAP:-$CAP_DEFAULT}

[ ${#ANTHROPIC} -gt 20 ] || { echo "That Claude key looks too short."; exit 1; }
[ ${#GOOGLE} -gt 20 ] || { echo "That Google key looks too short."; exit 1; }
[ -n "$CODES" ] || { echo "Add at least one access code."; exit 1; }

say "Saving settings on $APP"
az functionapp config appsettings set -n "$APP" -g "$RG" --only-show-errors -o none --settings \
  "ANTHROPIC_API_KEY=$ANTHROPIC" \
  "GOOGLE_MAPS_KEY=$GOOGLE" \
  "ROUTE_ACCESS_CODES=$CODES" \
  "ROUTE_MONTHLY_CAP_USD=$CAP" \
  "ROUTE_STORAGE=$CONN"

say "Done. Codes: $CODES  ·  Cap: \$$CAP a month"
echo "Open https://threefivesixtech.com/route and enter a code to try it."
