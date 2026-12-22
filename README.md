# Family Business OS

Responsive family business management MVP for people, duties, payroll records, finance, approvals, farms, mills, shops, vehicles, rental properties, inventory, suppliers, meetings, reports and audit trail.

## Run locally
Node.js 18+, then run npm install and npm start. Open http://localhost:10000.

On first launch, create the owner account with a strong password of at least 10 characters. The owner can create additional user logins and register family members and staff.

## Hosted data storage
The hosted Family Business OS is configured to use PostgreSQL/Neon when `NEON_DATABASE_URL` is provided. The application stores its shared business state in the `family_business_os.app_state` table and communication messages in `family_business_os.messages`. Keep automated database backups enabled and periodically test a restore. Do not treat a successful service deployment alone as proof that member sign-in and record access have been verified.

This operational starter is not a substitute for audited accounts, employment contracts, legal advice or statutory payroll compliance.