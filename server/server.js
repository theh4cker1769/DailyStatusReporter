
require("dotenv").config();

const express = require("express");
const cors = require("cors");
const nodemailer = require("nodemailer");
const fs = require("fs");
const path = require("path");

const { generateActivities } = require("./gemini");

const app = express();

app.use(cors());
app.use(express.json());

const {
  SMTP_HOST = "smtp.gmail.com",
  SMTP_PORT = 465,
  SMTP_USER,
  SMTP_PASS,
  TO,
  CC,
  GEMINI_API_KEY,
  GEMINI_MODEL,
} = process.env;

// ======================================
// Nodemailer Transport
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

// Safe SMTP configuration logging
console.log("SMTP CONFIG:", {
  host: SMTP_HOST,
  port: Number(SMTP_PORT),
  secure: Number(SMTP_PORT) === 465,
  userLoaded: Boolean(SMTP_USER),
  passLoaded: Boolean(SMTP_PASS),
});

// ======================================
// SMTP TEST API
// ======================================

app.get("/smtp-test", async (req, res) => {
  console.log("Starting SMTP verification...");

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
    console.error("SMTP TEST FAILED:", {
      code: error.code,
      command: error.command,
      responseCode: error.responseCode,
      response: error.response,
      message: error.message,
    });

    return res.status(500).json({
      success: false,
      code: error.code || null,
      command: error.command || null,
      responseCode: error.responseCode || null,
      message: error.message,
    });
  }
});

// ======================================
// History File
// ======================================

// Vercel temporary storage
const historyDir = path.join(
  "/tmp",
  "daily-status-reporter"
);

const historyFile = path.join(
  historyDir,
  "reports.json"
);

if (!fs.existsSync(historyDir)) {
  fs.mkdirSync(historyDir, { recursive: true });
}

if (!fs.existsSync(historyFile)) {
  fs.writeFileSync(historyFile, "[]");
}

// ======================================
// Read History
// ======================================

function getHistory() {
  try {
    const content = fs.readFileSync(
      historyFile,
      "utf8"
    ).trim();

    if (!content) return [];

    return JSON.parse(content);

  } catch (err) {
    console.error("History read failed:", err.message);
    return [];
  }
}

// ======================================
// Save Report
// ======================================

function saveReport(report) {
  const history = getHistory();

  history.unshift({
    id: Date.now(),
    ...report,
  });

  fs.writeFileSync(
    historyFile,
    JSON.stringify(history, null, 2)
  );
}

// ======================================
// Allow only one email per day
// ======================================

function hasSentToday() {
  const history = getHistory();

  const today = new Date().toLocaleDateString("en-GB");

  return history.some(
    (item) => item.date === today
  );
}

// ======================================
// Send Email
// ======================================

app.post("/send-email", async (req, res) => {
  try {
    const {
      subject,
      body,
      project,
      activities,
    } = req.body;

    if (!subject || !body || !TO || !SMTP_USER) {
      return res.status(400).json({
        success: false,
        message: "Missing email details or SMTP configuration.",
      });
    }

    // Prevent multiple emails in one day
    if (hasSentToday()) {
      return res.status(409).json({
        success: false,
        message: "Status report has already been sent today.",
      });
    }

    const mailOptions = {
      from: SMTP_USER,
      to: TO,
      cc: CC || undefined,
      subject,
      text: body,
    };

    let info = { messageId: null };

    if (SMTP_ENABLED) {
      info = await transporter.sendMail(mailOptions);
    }

    // Save report after successful email sending
    saveReport({
      date: new Date().toLocaleDateString("en-GB"),
      project,
      subject,
      activities,
      body,
      messageId: info.messageId,
      sentAt: new Date().toISOString(),
    });

    console.log("==================================");
    console.log("Email Sent Successfully");
    console.log("Project:", project);
    console.log("Message:", info.messageId);
    console.log("==================================");

    return res.status(200).json({
      success: true,
      message: "Email sent successfully.",
      messageId: info.messageId,
    });

  } catch (error) {
    console.error("Send Failed:", error);

    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
});

// ======================================
// Generate Activities (Gemini)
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
      `Gemini ${result.mode} → ${result.activities.length} activities (${result.model})`
    );

    return res.json({
      success: true,
      ...result,
    });

  } catch (error) {
    console.error(
      "Gemini generation failed:",
      error.message
    );

    return res.status(502).json({
      success: false,
      message: error.message,
    });
  }
});

// ======================================
// Get History
// ======================================

app.get("/history", (req, res) => {
  try {
    return res.json(getHistory());

  } catch (err) {
    return res.status(500).json({
      success: false,
      message: err.message,
    });
  }
});

// ======================================
// Health Check
// ======================================

app.get("/", (req, res) => {
  res.send("Daily Status Reporter Backend Running 🚀");
});

// ======================================
// Start Server
// ======================================

const PORT = process.env.PORT || 5000;

app.listen(PORT, () => {
  console.log("----------------------------------");
  console.log(`Server running on port ${PORT}`);
  console.log(`SMTP Host: ${SMTP_HOST}`);
  console.log(`SMTP Port: ${SMTP_PORT}`);
  console.log(`Email API: /send-email`);
  console.log(`SMTP Test: /smtp-test`);
  console.log(`History API: /history`);
  console.log(`AI API: /generate-activities`);
  console.log(
    `Gemini: ${GEMINI_API_KEY ? "configured" : "MISSING"}`
  );
  console.log("----------------------------------");
});
