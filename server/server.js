
require("dotenv").config();

const express = require("express");
const cors = require("cors");
const nodemailer = require("nodemailer");
const { Pool } = require("pg");

const { generateActivities } = require("./gemini");

const app = express();

app.use(cors());
app.use(express.json());

// ======================================
// ENVIRONMENT VARIABLES
// ======================================

const {
  SMTP_HOST = "smtp.gmail.com",
  SMTP_PORT = 465,
  SMTP_USER,
  SMTP_PASS,
  TO,
  CC,
  GEMINI_API_KEY,
  GEMINI_MODEL,
  DATABASE_URL,
} = process.env;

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

    // Validate request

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

    // Serialize daily report requests across backend instances.
    // The lock is automatically released when the transaction ends.

    await dbClient.query(
      "SELECT pg_advisory_xact_lock(72420261201)"
    );

    const today = getTodayIndiaDate();

    // Check whether a report already exists today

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

    // Send actual email

    let info = { messageId: null };

    if (SMTP_ENABLED) {
      info = await transporter.sendMail(mailOptions);
    }

    // Save successful report in Neon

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

    // Commit database transaction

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
// HEALTH CHECK
// ======================================

app.get("/", (req, res) => {
  res.send("Daily Status Reporter Backend Running 🚀");
});

// ======================================
// START SERVER
// ======================================

const PORT = process.env.PORT || 5000;

app.listen(PORT, () => {
  console.log("----------------------------------");
  console.log(`Server running on port ${PORT}`);
  console.log(`SMTP Host: ${SMTP_HOST}`);
  console.log(`SMTP Port: ${SMTP_PORT}`);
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
