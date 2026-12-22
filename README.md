# 📞 AI Order Calling Agent

বাংলাদেশি e-commerce-এর জন্য অর্ডার কনফার্মেশন অটো-কল সিস্টেম (IVR)।

## কীভাবে কাজ করে
1. ওয়েবসাইটে অর্ডার আসলে `POST /api/orders` — সঙ্গে সঙ্গে কাস্টমারকে কল যাবে।
2. বাংলা ভয়েস: “অর্ডার কনফার্ম করতে **১** চাপুন, বাতিল করতে **২** চাপুন।”
3. **১ চাপলে** → অর্ডার `confirmed` + WhatsApp কনফার্ম মেসেজ + Facebook **Purchase** event (Meta Conversions API, `event_id` = order id, duplicate হবে না)।
4. **২ চাপলে** → `cancelled`, Purchase event যাবে **না**।
5. কল না ধরলে / কিছু না চাপলে → `no_response` তালিকায় জমা; dashboard থেকে আবার কল বা manually confirm করা যাবে (সর্বোচ্চ ৩ বার auto attempt)।

## সত্যি কথা: খরচ
কোড ফ্রি, কিন্তু **আসল কল ফ্রি নয়**। বাংলাদেশি নম্বরে কল পৌঁছাতে paid voice provider লাগবে
(যেমন Talkify Interactive Calls API — তাদের পেজে Starter ৳২,৫০০ ও Growth ৳৫,০০০ দুই রকম তথ্য আছে, কেনার আগে portal-এ যাচাই করুন; কল/TTS খরচ আলাদা)।
Provider ছাড়া অ্যাপ **mock mode**-এ চলবে: কল/WhatsApp/Purchase শুধু log হবে, আসল কিছু যাবে না।
“৩৩ পয়সা/মিনিট” সাধারণত শুধু wholesale call rate — মাসিক fee, TTS, VAT আলাদা।

## চালানো
```bash
npm test          # 8 tests
npm start         # http://localhost:3000  (dashboard)
```
Env: `.env.example` দেখুন। Production-এ অবশ্যই `API_KEY` + `WEBHOOK_SECRET` সেট করুন।

## API
| Route | কাজ |
|---|---|
| `POST /api/orders` | অর্ডার তৈরি + অটো কল (`x-api-key` header) |
| `GET /api/orders?status=no_response` | তালিকা |
| `POST /api/orders/:id/confirm\|cancel\|retry` | manual action |
| `POST /webhook/call-result` | provider callback `{orderId,eventId,digit:"1"\|"2"}` বা `{result:"no_answer"}` — HMAC `x-signature: sha256=...`, idempotent |
| `GET /` | Bengali dashboard (phone-friendly) |
| `GET /health` | health + mock mode কিনা |

## Provider যোগ করা
`CALL_PROVIDER_URL` + `CALL_PROVIDER_KEY` সেট করলেই অ্যাপ ওই URL-এ POST করবে:
`{to, orderId, script, confirmDigit:"1", cancelDigit:"2", webhookUrl}`।
Provider-কে ফলাফল `POST /webhook/call-result`-এ পাঠাতে হবে।
WhatsApp: `WHATSAPP_API_URL/KEY` (official template/BSP)। Meta: `META_PIXEL_ID` + `META_CAPI_TOKEN`।

## Deploy
Render free: `render.yaml` আছে — repo connect করলেই deploy। ⚠️ Free tier-এ disk ephemeral,
`data/orders.json` restart-এ মুছতে পারে; production-এ persistent disk/DB লাগবে।

## নিরাপত্তা
Webhook HMAC, API key, duplicate event/order প্রতিরোধ, final order আর বদলায় না,
cancel-এ কখনো Purchase নয় — সব test দিয়ে যাচাই করা।
