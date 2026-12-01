
require("dotenv").config();

const express = require("express");
const cors = require("cors");
const nodemailer = require("nodemailer");
const crypto = require("crypto");
const { Pool } = require("pg");

const { generateActivities } = require("./gemini");

const app = express();

// ======================================
// ENVIRONMENT VARIABLES
// ======================================

const {
  PORT = 5000,

  SMTP_HOST = "smtp.gmail.com",
  SMTP_PORT = 465,
  SMTP_USER,
  SMTP_PASS,
  TO,
  CC,

  GEMINI_API_KEY,
  GEMINI_MODEL,

  DATABASE_URL,

  APP_PASSWORD,
  AUTH_SECRET,
  FRONTEND_URL,
} = process.env;

// ======================================
// VALIDATE AUTH CONFIGURATION
// ======================================

if (!APP_PASSWORD || !AUTH_SECRET || !FRONTEND_URL) {
  throw new Error(
    "Missing APP_PASSWORD, AUTH_SECRET or FRONTEND_URL environment variable."
  );
}

if (AUTH_SECRET.length < 32) {
  throw new Error("AUTH_SECRET must contain at least 32 characters.");
}

// ======================================
// MIDDLEWARE
// ======================================

app.use(
  cors({
    origin: FRONTEND_URL,
    credentials: true,
  })
);

app.use(express.json());

// ======================================
// AUTHENTICATION CONFIGURATION
// ======================================

const COOKIE_NAME = "daily_report_session";
const SESSION_DURATION = 7 * 24 * 60 * 60 * 1000;

// Create signed session token
function createToken() {
  const payload = Buffer.from(
    JSON.stringify({
      authenticated: true,
      exp: Date.now() + SESSION_DURATION,
    })
  ).toString("base64url");

  const signature = crypto
    .createHmac("sha256", AUTH_SECRET)
    .update(payload)
    .digest("base64url");

  return `${payload}.${signature}`;
}

// Verify signed session token
function verifyToken(token) {
  try {
    if (!token) return false;

    const [payload, signature] = token.split(".");

    if (!payload || !signature) return false;

    const expectedSignature = crypto
      .createHmac("sha256", AUTH_SECRET)
      .update(payload)
      .digest();

    const receivedSignature = Buffer.from(
      signature,
      "base64url"
    );

    if (
      receivedSignature.length !== expectedSignature.length ||
      !crypto.timingSafeEqual(
        receivedSignature,
        expectedSignature
      )
    ) {
      return false;
    }

    const data = JSON.parse(
      Buffer.from(payload, "base64url").toString()
    );

    return (
      data.authenticated === true &&
      typeof data.exp === "number" &&
      data.exp > Date.now()
    );
  } catch {
    return false;
  }
}

// Read cookie without requiring cookie-parser
function getCookie(req, name) {
  const cookies = (req.headers.cookie || "").split(";");

  const cookie = cookies.find((item) =>
    item.trim().startsWith(`${name}=`)
  );

  if (!cookie) return null;

  return decodeURIComponent(
    cookie.trim().substring(name.length + 1)
  );
}

// Protect private endpoints
function requireAuth(req, res, next) {
  const token = getCookie(req, COOKIE_NAME);

  if (!verifyToken(token)) {
    return res.status(401).json({
      success: false,
      message: "Authentication required.",
    });
  }

  next();
}

// ======================================
// LOGIN API
// ======================================

app.post("/auth/login", (req, res) => {
  const { password } = req.body;

  if (typeof password !== "string" || !password) {
    return res.status(400).json({
      success: false,
      message: "Please enter your password.",
    });
  }

  const submittedHash = crypto
    .createHash("sha256")
    .update(password)
    .digest();

  const correctHash = crypto
    .createHash("sha256")
    .update(APP_PASSWORD)
    .digest();

  if (!crypto.timingSafeEqual(submittedHash, correctHash)) {
    return res.status(401).json({
      success: false,
      message: "Incorrect password.",
    });
  }

  res.cookie(COOKIE_NAME, createToken(), {
    httpOnly: true,
    secure: true,
    sameSite: "none",
    path: "/",
    maxAge: SESSION_DURATION,
  });

  return res.status(200).json({
    success: true,
    message: "Login successful.",
  });
});

// ======================================
// VERIFY SESSION API
// ======================================

app.get("/auth/me", (req, res) => {
  const token = getCookie(req, COOKIE_NAME);

  if (!verifyToken(token)) {
    return res.status(401).json({
      authenticated: false,
    });
  }

  return res.status(200).json({
    authenticated: true,
  });
});

// ======================================
// LOGOUT API
// ======================================

app.post("/auth/logout", (req, res) => {
  res.clearCookie(COOKIE_NAME, {
    httpOnly: true,
    secure: true,
    sameSite: "none",
    path: "/",
  });

  return res.json({
    success: true,
    message: "Logged out successfully.",
  });
});

// ======================================
// PUBLIC HEALTH CHECK
// ======================================

app.get("/", (req, res) => {
  res.send("Daily Status Reporter Backend Running 🚀");
});

// ======================================
// PROTECT ALL REMAINING API ROUTES
// ======================================

app.use(requireAuth);

// ======================================
// SMTP CONFIGURATION
// ======================================

const SMTP_ENABLED = true;

const transporter = nodemailer.createTransport({
  host: SMTP_HOST,
  port: Number(SMTP_PORT),
  secure: Number(SMTP_PORT) === 465,

  auth: {
    user: SMTP_USER,
    pass: SMTP_PASS,
  },

  connectionTimeout: 15000,
  greetingTimeout: 15000,
  socketTimeout: 20000,
});

console.log("SMTP CONFIG:", {
  host: SMTP_HOST,
  port: Number(SMTP_PORT),
  secure: Number(SMTP_PORT) === 465,
  userLoaded: Boolean(SMTP_USER),
  passLoaded: Boolean(SMTP_PASS),
});

// ======================================
// NEON POSTGRESQL CONNECTION
// ======================================

if (!DATABASE_URL) {
  throw new Error("DATABASE_URL environment variable is missing.");
}

const pool = new Pool({
  connectionString: DATABASE_URL,

  ssl: {
    rejectUnauthorized: false,
  },

  max: 1,
  idleTimeoutMillis: 10000,
  connectionTimeoutMillis: 10000,
});

pool.on("error", (error) => {
  console.error("Neon pool error:", error.message);
});

// ======================================
// DATE HELPER - INDIA TIMEZONE
// ======================================

function getTodayIndiaDate() {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());

  const values = Object.fromEntries(
    parts.map((part) => [part.type, part.value])
  );

  return `${values.year}-${values.month}-${values.day}`;
}

// ======================================
// DATABASE CONNECTION TEST
// ======================================

app.get("/db-test", async (req, res) => {
  try {
    const result = await pool.query(
      "SELECT NOW() AS database_time"
    );

    return res.status(200).json({
      success: true,
      message: "Neon database connected successfully!",
      databaseTime: result.rows[0].database_time,
    });
  } catch (error) {
    console.error("Database connection failed:", error.message);

    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
});

// ======================================
// SMTP TEST API
// ======================================

app.get("/smtp-test", async (req, res) => {
  try {
    if (!SMTP_USER || !SMTP_PASS) {
      return res.status(503).json({
        success: false,
        message: "SMTP credentials are missing.",
      });
    }

    await transporter.verify();

    console.log("SMTP VERIFIED SUCCESSFULLY");

    return res.status(200).json({
      success: true,
      message: "Gmail SMTP connection successful!",
      host: SMTP_HOST,
      port: Number(SMTP_PORT),
    });
  } catch (error) {
    console.error("SMTP TEST FAILED:", error.message);

    return res.status(500).json({
      success: false,
      code: error.code || null,
      message: error.message,
    });
  }
});

// ======================================
// GET ALL REPORT HISTORY
// ======================================

async function getHistory() {
  const result = await pool.query(
    `SELECT
      id,
      TO_CHAR(report_date, 'DD/MM/YYYY') AS date,
      project,
      subject,
      activities,
      body,
      message_id AS "messageId",
      sent_at AS "sentAt"
    FROM reports
    ORDER BY report_date DESC, id DESC`
  );

  return result.rows;
}

// ======================================
// SEND EMAIL + SAVE TO NEON
// ======================================

app.post("/send-email", async (req, res) => {
  let dbClient;
  let transactionStarted = false;

  try {
    const {
      subject,
      body,
      project,
      activities,
    } = req.body;

    if (!subject || !body || !project || !TO || !SMTP_USER) {
      return res.status(400).json({
        success: false,
        message: "Missing email details or SMTP configuration.",
      });
    }

    if (!SMTP_PASS) {
      return res.status(503).json({
        success: false,
        message: "SMTP password is missing.",
      });
    }

    // Connect to Neon
    dbClient = await pool.connect();

    await dbClient.query("BEGIN");
    transactionStarted = true;

    // Prevent concurrent duplicate daily reports
    await dbClient.query(
      "SELECT pg_advisory_xact_lock(72420261201)"
    );

    const today = getTodayIndiaDate();

    // Check whether report already exists today
    const existingReport = await dbClient.query(
      `SELECT id
       FROM reports
       WHERE report_date = $1`,
      [today]
    );

    if (existingReport.rowCount > 0) {
      await dbClient.query("ROLLBACK");
      transactionStarted = false;

      return res.status(409).json({
        success: false,
        message: "Status report has already been sent today.",
      });
    }

    // Prepare email
    const mailOptions = {
      from: SMTP_USER,
      to: TO,
      cc: CC || undefined,
      subject,
      text: body,
    };

    // Send email
    let info = { messageId: null };

    if (SMTP_ENABLED) {
      info = await transporter.sendMail(mailOptions);
    }

    // Save report in Neon
    const insertResult = await dbClient.query(
      `INSERT INTO reports (
        report_date,
        project,
        subject,
        activities,
        body,
        message_id,
        sent_at
      )
      VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7)
      RETURNING id`,
      [
        today,
        project,
        subject,
        JSON.stringify(activities || []),
        body,
        info.messageId,
        new Date().toISOString(),
      ]
    );

    await dbClient.query("COMMIT");
    transactionStarted = false;

    console.log("==================================");
    console.log("EMAIL SENT SUCCESSFULLY");
    console.log("Project:", project);
    console.log("Report ID:", insertResult.rows[0].id);
    console.log("Message ID:", info.messageId);
    console.log("Saved to Neon PostgreSQL");
    console.log("==================================");

    return res.status(200).json({
      success: true,
      message: "Email sent and report saved successfully.",
      messageId: info.messageId,
      reportId: insertResult.rows[0].id,
    });
  } catch (error) {
    console.error("SEND EMAIL FAILED:", error);

    if (dbClient && transactionStarted) {
      try {
        await dbClient.query("ROLLBACK");
      } catch (rollbackError) {
        console.error("Rollback failed:", rollbackError.message);
      }
    }

    return res.status(500).json({
      success: false,
      message: error.message || "Failed to send email.",
    });
  } finally {
    if (dbClient) {
      dbClient.release();
    }
  }
});

// ======================================
// GENERATE ACTIVITIES - GEMINI AI
// ======================================

app.post("/generate-activities", async (req, res) => {
  try {
    const {
      project,
      notes,
      count,
      examples,
    } = req.body;

    if (!project) {
      return res.status(400).json({
        success: false,
        message: "Please select a project first.",
      });
    }

    if (!GEMINI_API_KEY) {
      return res.status(503).json({
        success: false,
        message: "AI generation is not configured.",
      });
    }

    const result = await generateActivities({
      project,
      notes,
      count,
      examples,
      apiKey: GEMINI_API_KEY,
      models: GEMINI_MODEL
        ? [GEMINI_MODEL]
        : undefined,
    });

    console.log(
      `Gemini ${result.mode} -> ${result.activities.length} activities (${result.model})`
    );

    return res.json({
      success: true,
      ...result,
    });
  } catch (error) {
    console.error("Gemini generation failed:", error.message);

    return res.status(502).json({
      success: false,
      message: error.message,
    });
  }
});

// ======================================
// GET HISTORY API
// ======================================

app.get("/history", async (req, res) => {
  try {
    const history = await getHistory();

    return res.status(200).json(history);
  } catch (error) {
    console.error("History fetch failed:", error.message);

    return res.status(500).json({
      success: false,
      message: "Unable to fetch report history.",
    });
  }
});

// ======================================
// START SERVER
// ======================================

app.listen(PORT, () => {
  console.log("----------------------------------");
  console.log(`Server running on port ${PORT}`);
  console.log(`SMTP Host: ${SMTP_HOST}`);
  console.log(`SMTP Port: ${SMTP_PORT}`);
  console.log("Authentication: Enabled");
  console.log("Login API: /auth/login");
  console.log("Session API: /auth/me");
  console.log("Logout API: /auth/logout");
  console.log("Email API: /send-email");
  console.log("SMTP Test: /smtp-test");
  console.log("Database Test: /db-test");
  console.log("History API: /history");
  console.log("AI API: /generate-activities");
  console.log(
    `Gemini: ${GEMINI_API_KEY ? "configured" : "MISSING"}`
  );
  console.log("----------------------------------");
});
