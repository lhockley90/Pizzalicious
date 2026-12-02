# Pizza-Liciouss website + Slice Club

A one-page site for Pizza-Liciouss (4 Lower Cardiff Road, Pwllheli) with a customer sign-up ("Slice Club") that sends automated offer emails.

```
index.html            the website
unsubscribe.html      page linked from every email
config.js             orderUrl + clubApi (the only things to edit on the site)
supabase/migrations/  001 = tables, 002 = daily email schedule
supabase/functions/slice-club/index.ts   sign-ups, order tracking, emails
```

## What the emails do

| Email | When it goes | Default offer (change in secrets) |
|---|---|---|
| Welcome | Straight after sign-up | 10% off, code SLICE10 |
| Birthday | On their birthday (if given) | Free dessert, code BDAY |
| We miss you | 30 days with no Order tap | 15% off, code MISSYOU15 |
| Come back | 60 days with no Order tap | Free garlic bread, code COMEBACK |
| Regulars | 3+ Order taps in 30 days, once a month | Free dessert over £20, code REGULAR |
| Broadcast | Whenever you send one (see below) | Whatever you write |

Nobody gets more than one email in 5 days (birthdays excepted), and the same email never goes twice for the same quiet spell.

**How "hasn't ordered" is measured:** orders happen on FoodHub, which the site can't see. So the system counts taps on Order buttons on the site and in the emails (members are recognised by a token saved in their browser and in their email links). Someone who orders through the FoodHub app or by phone will look quiet and may get a win-back offer early. That's the trade-off without FoodHub's order data.

**The codes must exist.** Agree the offers with the owner, then set them up in FoodHub (or tell staff to honour them on the phone) before switching emails on.

## Setup (about 30 minutes)

1. **Supabase project.** Run `001_slice_club.sql` in the SQL editor (or apply as a migration).
2. **Deploy the function** `slice-club` with **Verify JWT turned off**.
3. **Resend** (resend.com, free up to 100 emails/day, 3,000/month):
   - Add a sending domain, e.g. `mail.aiengineered.co.uk`, and paste the DNS records into Cloudflare.
   - Create an API key.
4. **Function secrets** (Supabase → Edge Functions → Secrets):
   ```
   RESEND_API_KEY   re_...
   FROM_EMAIL       Pizza-Liciouss <slice-club@mail.aiengineered.co.uk>
   REPLY_TO         the shop's email (optional)
   SITE_URL         https://pizza-liciouss.aiengineered.co.uk   (where index.html lives)
   SITE_ORIGINS     https://pizza-liciouss.aiengineered.co.uk   (comma-separate extra domains)
   ORDER_URL        the shop's FoodHub ordering link
   CRON_SECRET      any long random string
   ADMIN_SECRET     another long random string
   OFFER_WELCOME / OFFER_WINBACK / OFFER_WINBACK2 / OFFER_REGULARS / OFFER_BIRTHDAY / OFFER_TERMS   (optional)
   MAX_PER_RUN      90 on Resend free; raise on a paid plan
   ```
5. **Schedule:** edit the two placeholders in `002_daily_cron.sql` and run it.
6. **Site:** in `config.js` set `clubApi` to `https://YOUR-PROJECT-REF.supabase.co/functions/v1/slice-club` and `orderUrl` to the FoodHub ordering link. Push to GitHub → Vercel → Cloudflare subdomain as usual.
7. **Test:** join with your own email → welcome email arrives → tap Order in it → check `pl_member_overview` shows 1 order tap. Run the daily job by hand:
   ```
   curl -X POST https://YOUR-PROJECT-REF.supabase.co/functions/v1/slice-club/daily -H "x-cron-secret: YOUR_CRON_SECRET"
   ```

## Sending a one-off offer

```
curl -X POST https://YOUR-PROJECT-REF.supabase.co/functions/v1/slice-club/broadcast \
  -H "x-admin-secret: YOUR_ADMIN_SECRET" -H "content-type: application/json" \
  -d '{"subject":"2-for-1 Tuesday","body":"This Tuesday only, for Slice Club members:","offer":"Second pizza free, code TWOFOR1","dry_run":true}'
```
Remove `"dry_run":true` to send for real. Each subject can only go to each member once a day.

## Before it goes live

- **Google:** `index.html` has a `noindex` line so the pitch preview stays off Google. Delete it at launch, then submit the site in Search Console.
- **Don't take real sign-ups early:** only set `clubApi` once the owner has agreed, since the list is collected in the shop's name.
- **Order link:** if the new site replaces the FoodHub site on `pizza-liciousspwllheli.co.uk`, the current `/order-now` page may go with it. Get the shop's standalone FoodHub ordering link first and put it in `config.js` and `ORDER_URL`.
- **Menu:** the dishes on the page are examples. Swap in the shop's real best-sellers (prices stay on FoodHub).
- **Data protection:** the shop is the data controller for the member list; you're processing it for them. Keep the consent wording as is (it's stored with each sign-up), keep the unsubscribe link in every email, and agree in writing who looks after the data.
- **Opening hours:** not published anywhere I could find. Add them to the Find us section once the owner confirms.
