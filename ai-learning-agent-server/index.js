require("node:dns").setServers(["8.8.8.8", "1.1.1.1"]);

const { MongoClient, ServerApiVersion, ObjectId } = require("mongodb");
const express = require("express");
const cors = require("cors");
const dotenv = require("dotenv");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const { GoogleGenAI, Type } = require("@google/genai");
const { initializeApp, cert } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");

dotenv.config();

const app = express();

// middleware
app.use(cors());
app.use(express.json());

// ====================== FIREBASE ADMIN ======================
let auth;
try {
  const decoded = Buffer.from(process.env.FB_SERVICE_KEY, "base64").toString(
    "utf8",
  );
  const serviceAccount = JSON.parse(decoded);

  initializeApp({
    credential: cert(serviceAccount),
  });

  auth = getAuth();
} catch (error) {
  console.error("Firebase init error:", error.message);
}

// Gemini
const ai = new GoogleGenAI();

// MongoDB
const uri = `mongodb+srv://${process.env.DB_USER}:${process.env.DB_PASS}@cluster0.dmnxhxd.mongodb.net/?appName=Cluster0`;
const client = new MongoClient(uri, {
  serverApi: {
    version: ServerApiVersion.v1,
    strict: true,
    deprecationErrors: true,
  },
});

let db,
  userCollection,
  searchInfoCollection,
  contactCollection,
  dbConnectionPromise;

async function connectDB() {
  if (db) return db;

  if (!dbConnectionPromise) {
    dbConnectionPromise = (async () => {
      try {
        await client.connect();

        db = client.db("AI-Learner");

        userCollection = db.collection("Users");
        searchInfoCollection = db.collection("Search Infos");
        contactCollection = db.collection("Contact");

        console.log("MongoDB connected successfully");

        return db;
      } catch (error) {
        dbConnectionPromise = null;
        console.error("MongoDB connection failed:", error);
        throw error;
      }
    })();
  }

  return dbConnectionPromise;
}

// Connect once when the function starts
connectDB();

// ====================== JWT MIDDLEWARES ======================
const verifyToken = (req, res, next) => {
  const authHeader = req.headers.authorization;

  if (!authHeader) {
    return res.status(401).send({ message: "Unauthorized access" });
  }

  const token = authHeader.split(" ")[1];

  jwt.verify(token, process.env.ACCESS_TOKEN_SECRET, (err, decoded) => {
    if (err) {
      return res.status(403).send({ message: "Forbidden access" });
    }
    req.decoded = decoded;
    next();
  });
};

const verifyAdmin = async (req, res, next) => {
  try {
    await connectDB();
    const email = req.decoded.email;
    const user = await userCollection.findOne({ email });

    if (!user || user.role !== "admin") {
      return res.status(403).send({ message: "Forbidden: Admin only" });
    }
    next();
  } catch (error) {
    res.status(500).send({ message: "Server error" });
  }
};

// ====================== AUTH API ======================
app.post("/jwt", async (req, res) => {
  const user = req.body;
  const token = jwt.sign(user, process.env.ACCESS_TOKEN_SECRET, {
    expiresIn: "7d",
  });
  res.send({ token });
});

// ====================== USERS API ======================
app.post("/users", async (req, res) => {
  try {
    await connectDB();
    const userInfo = req.body;

    const existingUser = await userCollection.findOne({
      email: userInfo.email,
    });
    if (existingUser) {
      return res.status(400).send({ message: "User already exists" });
    }

    if (userInfo.password) {
      const salt = await bcrypt.genSalt(10);
      userInfo.password = await bcrypt.hash(userInfo.password, salt);
    }

    if (!userInfo.role) userInfo.role = "user";

    const result = await userCollection.insertOne(userInfo);
    res.status(201).send(result);
  } catch (error) {
    res.status(500).send({ message: error.message });
  }
});

app.post("/login", async (req, res) => {
  try {
    await connectDB();
    const { email, password } = req.body;

    const user = await userCollection.findOne({ email });
    if (!user) return res.status(401).send({ message: "User not found" });
    if (!user.password)
      return res
        .status(401)
        .send({ message: "Password not set for this user" });

    const isPasswordValid = await bcrypt.compare(password, user.password);
    if (!isPasswordValid)
      return res.status(401).send({ message: "Invalid password" });

    const token = jwt.sign(
      { email: user.email },
      process.env.ACCESS_TOKEN_SECRET,
      {
        expiresIn: "7d",
      },
    );

    const { password: pwd, ...userWithoutPassword } = user;
    res.send({ token, user: userWithoutPassword });
  } catch (error) {
    res.status(500).send({ message: error.message });
  }
});

app.get("/users/:email", verifyToken, async (req, res) => {
  try {
    await connectDB();
    const email = req.params.email;

    if (req.decoded.email !== email) {
      const user = await userCollection.findOne({ email: req.decoded.email });
      if (user?.role !== "admin") {
        return res.status(403).send({ message: "Forbidden access" });
      }
    }

    const user = await userCollection.findOne({ email });
    if (user?.password) delete user.password;
    res.send(user);
  } catch (error) {
    res.status(500).send({ message: error.message });
  }
});

app.get("/users", verifyToken, verifyAdmin, async (req, res) => {
  try {
    await connectDB();
    const result = await userCollection.find().toArray();
    const safeUsers = result.map(({ password, ...user }) => user);
    res.send(safeUsers);
  } catch (error) {
    res.status(500).send({ message: error.message });
  }
});

app.patch("/users/role/:id", verifyToken, verifyAdmin, async (req, res) => {
  try {
    await connectDB();
    const { id } = req.params;
    const { role } = req.body;

    const result = await userCollection.updateOne(
      { _id: new ObjectId(id) },
      { $set: { role } },
    );
    res.send(result);
  } catch (error) {
    res.status(500).send({ message: error.message });
  }
});

app.delete("/users/:id", verifyToken, verifyAdmin, async (req, res) => {
  try {
    await connectDB();
    const { id } = req.params;

    const user = await userCollection.findOne({ _id: new ObjectId(id) });
    if (!user) return res.status(404).send({ message: "User not found" });

    // Delete from Firebase
    try {
      const firebaseUser = await auth.getUserByEmail(user.email);
      await auth.deleteUser(firebaseUser.uid);
    } catch (firebaseError) {
      console.log("Firebase delete skipped:", firebaseError.message);
    }

    await searchInfoCollection.deleteMany({ email: user.email });
    const result = await userCollection.deleteOne({ _id: new ObjectId(id) });

    res.send({
      success: true,
      deletedCount: result.deletedCount,
      message: "User deleted",
    });
  } catch (error) {
    res.status(500).send({ message: "Failed to delete user" });
  }
});

// ====================== AI QUIZ / SEARCH DATA ======================
app.post("/search-data", verifyToken, async (req, res) => {
  try {
    await connectDB();
    const { searchData, email, userAnswers, userScore, topicName, query } =
      req.body;

    if (req.decoded.email !== email) {
      return res.status(403).send({ message: "Forbidden access" });
    }

    const result = await searchInfoCollection.insertOne({
      searchData,
      email,
      userAnswers,
      userScore,
      topicName,
      query,
      favouriteTopic: false,
      createdAt: new Date(),
    });

    res.send({ success: true, insertedId: result.insertedId });
  } catch (error) {
    res.status(500).send({ message: error.message });
  }
});

app.get("/search-data", verifyToken, async (req, res) => {
  try {
    await connectDB();

    const { email } = req.query;

    if (!email) {
      return res.status(400).send({
        message: "Email is required",
      });
    }

    if (req.decoded.email !== email) {
      return res.status(403).send({
        message: "Forbidden access",
      });
    }

    const result = await searchInfoCollection
      .find({ email })
      .sort({ createdAt: -1 })
      .toArray();

    res.send(result);
  } catch (error) {
    console.error("Search data error:", error);

    res.status(500).send({
      message: "Failed to fetch search data",
      error: error.message,
    });
  }
});

app.get("/search-data/all", verifyToken, verifyAdmin, async (req, res) => {
  try {
    await connectDB();
    const result = await searchInfoCollection
      .find()
      .sort({ createdAt: -1 })
      .toArray();
    res.send(result);
  } catch (error) {
    res.status(500).send({ message: error.message });
  }
});

app.delete("/search-data/:id", verifyToken, verifyAdmin, async (req, res) => {
  try {
    await connectDB();
    const { id } = req.params;
    const result = await searchInfoCollection.deleteOne({
      _id: new ObjectId(id),
    });
    res.send(result);
  } catch (error) {
    res.status(500).send({ message: error.message });
  }
});

app.patch("/mark-favourite", verifyToken, async (req, res) => {
  try {
    await connectDB();
    const { id, favouriteTopic } = req.body;
    const result = await searchInfoCollection.updateOne(
      { _id: new ObjectId(id) },
      { $set: { favouriteTopic } },
    );
    res.send(result);
  } catch (error) {
    res.status(500).send({ message: error.message });
  }
});

// ====================== CONTACT ======================
app.post("/contact", async (req, res) => {
  try {
    await connectDB();
    const contactData = { ...req.body, createdAt: new Date() };
    const result = await contactCollection.insertOne(contactData);
    res.send({ success: true, insertedId: result.insertedId });
  } catch (error) {
    res.status(500).send({ message: error.message });
  }
});

app.get("/contact", verifyToken, verifyAdmin, async (req, res) => {
  try {
    await connectDB();
    const result = await contactCollection
      .find()
      .sort({ createdAt: -1 })
      .toArray();
    res.send(result);
  } catch (error) {
    res.status(500).send({ message: error.message });
  }
});

app.delete("/contact/:id", verifyToken, verifyAdmin, async (req, res) => {
  try {
    await connectDB();
    const { id } = req.params;
    const result = await contactCollection.deleteOne({ _id: new ObjectId(id) });
    res.send(result);
  } catch (error) {
    res.status(500).send({ message: error.message });
  }
});

// ====================== GENERATE QUIZ ======================
// ====================== GENERATE QUIZ (with model fallback) ======================
app.post("/generate-quiz", verifyToken, async (req, res) => {
  try {
    const { topicName, query } = req.body;

    if (!topicName || !query) {
      return res
        .status(400)
        .send({ message: "Topic name and query are required" });
    }

    // Preferred order – put your best/fastest model first
    const modelsToTry = [
      "gemini-3.1-flash-lite", // your primary
      "gemini-2.5-flash", // strong fallback
      "gemini-2.0-flash",
      "gemini-1.5-flash",
      "gemini-1.5-pro", // slower but more reliable when others are busy
    ];

    let lastError = null;
    let quiz = null;
    let usedModel = null;

    for (const model of modelsToTry) {
      try {
        console.log(`Trying model: ${model}`);

        const response = await ai.models.generateContent({
          model,
          contents: `
            You are an expert quiz generator.
            Create a quiz based on:
              Topic: ${topicName}
              Query: ${query}
              Generate exactly 10 multiple-choice questions.
              Each question must have:
              1. A clear question
              2. Exactly 4 options
              3. One correct answer
              4. A short explanation
          `,
          config: {
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                questions: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      question: { type: Type.STRING },
                      options: {
                        type: Type.ARRAY,
                        items: { type: Type.STRING },
                      },
                      correctAnswer: { type: Type.STRING },
                      explanation: { type: Type.STRING },
                    },
                    required: [
                      "question",
                      "options",
                      "correctAnswer",
                      "explanation",
                    ],
                  },
                },
              },
              required: ["questions"],
            },
          },
        });

        quiz = JSON.parse(response.text);
        usedModel = model;
        break; // success → stop trying more models
      } catch (err) {
        lastError = err;
        console.warn(`Model ${model} failed:`, err.message);

        // Optional: only continue on certain errors (busy / rate-limit / unavailable)
        const isRetryable =
          err.message?.includes("429") ||
          err.message?.includes("503") ||
          err.message?.includes("RESOURCE_EXHAUSTED") ||
          err.message?.includes("UNAVAILABLE") ||
          err.message?.toLowerCase().includes("busy") ||
          err.message?.toLowerCase().includes("overloaded");

        if (!isRetryable) {
          // Non-retryable error (bad request, auth, etc.) → stop immediately
          throw err;
        }

        // continue to next model
      }
    }

    if (!quiz) {
      console.error("All models failed. Last error:", lastError);
      return res.status(503).send({
        message: "All AI models are currently busy. Please try again later.",
        error: lastError?.message,
      });
    }

    // Optional: return which model was used (helpful for debugging)
    res.status(200).send({
      ...quiz,
      _meta: { modelUsed: usedModel },
    });
  } catch (error) {
    console.error("Quiz generation error:", error);
    res.status(500).send({ message: "Failed to generate quiz" });
  }
});

// ====================== TEST ROUTE ======================
app.get("/", (req, res) => {
  res.send("AI Learning Agent Server is running");
});

// ====================== EXPORT FOR VERCEL ======================
module.exports = app;
