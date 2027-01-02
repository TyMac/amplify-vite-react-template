import { type ClientSchema, a, defineData } from "@aws-amplify/backend";
import { geminiApi } from "../function/gemini-api/resource";
import { coffeeShops } from "../function/coffee-shops/resource";
import { modelAdmin } from "../function/model-admin/resource";

const schema = a.schema({
  // ============================================
  // PRODUCTS - Coffee gear with affiliate links
  // ============================================
  Product: a
    .model({
      // Amazon data
      asin: a.string().required(),
      title: a.string().required(),
      brand: a.string(),
      price: a.float(),
      rating: a.float(),
      reviews: a.integer(),
      thumbnail: a.string(),
      affiliateUrl: a.string().required(),

      // Categorization
      category: a.enum([
        "GRINDER",
        "FILTER",
        "DRIPPER",
        "KETTLE",
        "SCALE",
        "BREWER",
        "ACCESSORY",
      ]),
      subcategory: a.string(), // hand_grinder, electric_grinder, v60_filter, etc.

      // Trait scores (1-10)
      clarityScore: a.integer(),
      bodyScore: a.integer(),
      consistencyScore: a.integer(),
      valueScore: a.integer(),

      // Characteristics
      beginnerFriendly: a.boolean(),
      portability: a.enum(["STATIONARY", "PORTABLE", "TRAVEL"]),
      powerType: a.enum(["MANUAL", "ELECTRIC", "NONE"]),
      priceRange: a.enum(["BUDGET", "MID", "PREMIUM", "LUXURY"]),

      // Matching
      bestFor: a.string().array(), // ['light_roast', 'clarity', 'gesha']
      avoidFor: a.string().array(),
      shortDesc: a.string(),

      // Filter-specific
      flowRate: a.enum(["SLOW", "MEDIUM", "FAST"]), // for filters
      grindSizeRec: a.enum([
        "FINE",
        "MEDIUM_FINE",
        "MEDIUM",
        "MEDIUM_COARSE",
        "COARSE",
      ]),

      // Metadata
      lastPriceUpdate: a.datetime(),
      isActive: a.boolean().default(true),
    })
    .secondaryIndexes((index) => [index("category"), index("asin")])
    .authorization((allow) => [
      allow.publicApiKey(),
      allow.guest(),
      allow.authenticated(),
    ]),

  // ============================================
  // BREW APPROACHES - Complete brewing methods
  // ============================================
  BrewApproach: a
    .model({
      name: a.string().required(), // "V60 Fine Grind Method"
      slug: a.string().required(), // "v60-fine-grind"

      // When to use this approach
      targetProfiles: a.string().array(), // ['washed_gesha', 'light_roast_floral']
      flavorGoal: a.enum([
        "CLARITY",
        "BODY",
        "BALANCED",
        "SWEETNESS",
        "BRIGHTNESS",
      ]),

      // The technique
      description: a.string().required(),
      grindSize: a.enum([
        "FINE",
        "MEDIUM_FINE",
        "MEDIUM",
        "MEDIUM_COARSE",
        "COARSE",
      ]),
      waterTemp: a.integer(), // Celsius
      ratio: a.string(), // "1:16"
      brewTime: a.string(), // "2:30-3:00"
      technique: a.string(), // "Bloom 45s, slow spiral pour..."

      // Required gear (product IDs or ASINs)
      requiredDripper: a.string(),
      requiredFilter: a.string(),
      recommendedGrinder: a.string(),
      optionalGear: a.string().array(),

      // Why this works
      reasoning: a.string(),

      // Ordering
      priority: a.integer().default(0),
      isActive: a.boolean().default(true),
    })
    .secondaryIndexes((index) => [index("slug"), index("flavorGoal")])
    .authorization((allow) => [
      allow.publicApiKey(),
      allow.guest(),
      allow.authenticated(),
    ]),

  // ============================================
  // COFFEE PROFILES - Coffee characteristics
  // ============================================
  CoffeeProfile: a
    .model({
      name: a.string().required(), // "Washed Ethiopian Gesha"
      slug: a.string().required(), // "washed-ethiopian-gesha"

      // Origin info
      origin: a.string(),
      region: a.string(),
      variety: a.string(), // gesha, bourbon, typica
      processing: a.enum(["WASHED", "NATURAL", "HONEY", "ANAEROBIC", "OTHER"]),
      roastLevel: a.enum([
        "LIGHT",
        "MEDIUM_LIGHT",
        "MEDIUM",
        "MEDIUM_DARK",
        "DARK",
      ]),

      // Flavor characteristics
      flavorNotes: a.string().array(), // ['jasmine', 'bergamot', 'stone fruit']
      acidity: a.enum(["LOW", "MEDIUM", "HIGH", "BRIGHT"]),
      body: a.enum(["LIGHT", "MEDIUM", "FULL"]),
      sweetness: a.enum(["LOW", "MEDIUM", "HIGH"]),

      // What it needs
      recommendedApproach: a.enum(["CLARITY", "BODY", "BALANCED"]),
      brewingNotes: a.string(), // "Benefits from high extraction, clarity-focused brewing"

      // Linked approaches
      suggestedApproaches: a.string().array(), // approach slugs
    })
    .secondaryIndexes((index) => [index("slug"), index("processing")])
    .authorization((allow) => [
      allow.publicApiKey(),
      allow.guest(),
      allow.authenticated(),
    ]),

  // ============================================
  // USER PREFERENCES - Track user's setup
  // ============================================
  UserPreference: a
    .model({
      userId: a.string().required(),

      // Their equipment
      ownedProducts: a.string().array(), // product IDs they own

      // Preferences
      preferManual: a.boolean(),
      preferElectric: a.boolean(),
      budgetRange: a.enum(["BUDGET", "MID", "PREMIUM", "NO_LIMIT"]),
      spaceConstrained: a.boolean(),
      travelFrequent: a.boolean(),

      // Taste preferences
      flavorPreference: a.enum(["CLARITY", "BODY", "BALANCED"]),

      // Equipment
      grinder: a.string(),
      filterPaper: a.string(),
      dripper: a.string(),
      kettle: a.string(),
      scale: a.string(),

      // Display preferences
      timezone: a.string(), // IANA timezone string e.g. "America/New_York"

      // Tracking
      clickedProducts: a.string().array(), // for conversion tracking
    })
    .secondaryIndexes((index) => [index("userId")])
    .authorization((allow) => [
      allow.publicApiKey(),
      allow.guest(),
      allow.authenticated(),
    ]),

  // ============================================
  // RECOMMENDATION LOG - Track what we suggest
  // ============================================
  RecommendationLog: a
    .model({
      sessionId: a.string(),
      userId: a.string(),

      // Context
      coffeeProfile: a.string(), // slug
      userQuery: a.string(),

      // What we recommended
      recommendedProducts: a.string().array(),
      recommendedApproaches: a.string().array(),

      // Outcome
      clickedProduct: a.string(),
      convertedProduct: a.string(), // if they bought via affiliate

      timestamp: a.datetime(),
    })
    .authorization((allow) => [
      allow.publicApiKey(),
      allow.guest(),
      allow.authenticated(),
    ]),

  // ============================================
  // AI USAGE LIMITS - Anonymous daily quota tracking
  // ============================================
  AiUsageLimit: a
    .model({
      identityDate: a.string().required(), // e.g. anon:<deviceId>#2026-05-08
      identityKey: a.string().required(), // e.g. anon:<deviceId>
      date: a.string().required(), // YYYY-MM-DD UTC
      count: a.integer().required(),
      lastRequestAt: a.datetime(),
      expiresAt: a.integer(), // DynamoDB TTL epoch seconds
    })
    .identifier(["identityDate"])
    .secondaryIndexes((index) => [index("identityKey"), index("date")])
    .authorization((allow) => [allow.owner()]),

  // ============================================
  // CHAT SESSIONS - User chat history
  // ============================================
  ChatSession: a
    .model({
      userId: a.string(), // null for anonymous, populated for authenticated
      deviceId: a.string(), // for anonymous tracking
      name: a.string().required(),
      messages: a.json().required(), // Array of {id, role, content, timestamp}
      tags: a.string().array(), // User-defined tags e.g. ["gesha", "Ethiopia"]
      createdAt: a.datetime(),
      updatedAt: a.datetime(),
    })
    .secondaryIndexes((index) => [index("userId"), index("deviceId")])
    .authorization((allow) => [
      allow.publicApiKey().to(["create", "read", "update", "delete"]),
      allow.guest().to(["create", "read", "update", "delete"]),
      allow.owner(),
    ]),

  // ============================================
  // BREW JOURNAL - User tasting notes
  // ============================================
  // COFFEE BATCH - Represents a specific bag/lot of coffee
  // Identified by roaster + coffeeName + roastDate
  // ============================================
  CoffeeBatch: a
    .model({
      userId: a.string().required(),
      coffeeName: a.string().required(),
      roaster: a.string(),
      roastDate: a.date(),
      origin: a.string(),
      variety: a.string(),
      altitude: a.integer(), // meters above sea level (masl)
      processing: a.enum(["WASHED", "NATURAL", "HONEY", "ANAEROBIC", "OTHER"]),
      processingNote: a.string(),
      roastLevel: a.enum([
        "LIGHT",
        "MEDIUM_LIGHT",
        "MEDIUM",
        "MEDIUM_DARK",
        "DARK",
      ]),
      roastLevelNote: a.string(),
      color: a.string(), // deterministic hex color derived from id
      notes: a.string(), // general notes about the batch
    })
    .secondaryIndexes((index) => [index("userId")])
    .authorization((allow) => [
      allow.publicApiKey().to(["create", "read", "update", "delete"]),
      allow.guest().to(["create", "read", "update", "delete"]),
      allow.owner(),
    ]),

  // ============================================
  BrewJournal: a
    .model({
      userId: a.string(), // null for anonymous, populated for authenticated
      coffeeBatchId: a.string(), // links to CoffeeBatch
      chatSessionIds: a.string().array(), // links to ChatSession (multiple chats can be pinned)

      // Coffee details (kept for backward compat; batch is source of truth when coffeeBatchId set)
      coffeeName: a.string().required(),
      roaster: a.string(),
      roastDate: a.date(),
      origin: a.string(),
      variety: a.string(), // bean variety e.g. gesha, bourbon
      altitude: a.integer(), // meters above sea level (masl) e.g. 1800
      processing: a.enum(["WASHED", "NATURAL", "HONEY", "ANAEROBIC", "OTHER"]),
      processingNote: a.string(), // notes on how processing affected the cup
      roastLevel: a.enum([
        "LIGHT",
        "MEDIUM_LIGHT",
        "MEDIUM",
        "MEDIUM_DARK",
        "DARK",
      ]),
      roastLevelNote: a.string(), // notes on how roast level affected the cup

      // Brew details
      brewMethod: a.string(),
      grindSize: a.string(),
      waterTemp: a.integer(), // Celsius
      brewTime: a.string(), // "2:30"
      ratio: a.string(), // "1:16"
      dose: a.string(), // "20g"
      yield: a.string(), // "320g"
      daysFromRoast: a.integer(), // days between roastDate and brewDate

      // Extraction metrics
      tds: a.float(), // Total Dissolved Solids (%) e.g. 1.35
      extractionYield: a.float(), // Extraction yield (%) e.g. 20.1
      extractionNote: a.string(), // free-text observations on extraction

      // Tasting notes
      initialImpressions: a.string(), // first impressions before deep analysis
      tastingNotes: a.string(), // main journal entry (markdown supported)
      flavorNotes: a.string().array(), // ['blueberry', 'chocolate']
      rating: a.integer(), // 1-10

      // Aroma
      aroma: a.integer(), // dry aroma score 1-5
      aromaNote: a.string(), // free text aroma description

      // Experience
      clarity: a.integer(), // 1-10
      body: a.integer(), // 1-10
      sweetness: a.integer(), // 1-10
      acidity: a.integer(), // 1-10
      finish: a.integer(), // aftertaste score 1-5
      florality: a.integer(), // floral/herbal score 1-5
      bitterness: a.integer(), // bitterness score 1-5
      spicy: a.integer(), // spicy/peppery notes 1-5
      salty: a.integer(), // saltiness / mineral quality 1-5
      berryFruit: a.integer(), // berry fruit notes 1-5
      citrusFruit: a.integer(), // citrus fruit notes 1-5
      stoneFruit: a.integer(), // stone fruit notes 1-5
      chocolate: a.integer(), // chocolate notes 1-5
      caramel: a.integer(), // caramel notes 1-5
      smoky: a.integer(), // smoky notes 1-5
      savory: a.integer(), // savory / umami notes 1-5
      finishNote: a.string(), // free text finish description

      // Metadata
      brewDate: a.datetime(),
      photos: a.string().array(), // S3 URLs (future)
      createdAt: a.datetime(),
      updatedAt: a.datetime(),
    })
    .secondaryIndexes((index) => [index("userId"), index("coffeeBatchId")])
    .authorization((allow) => [
      allow.publicApiKey().to(["create", "read", "update", "delete"]),
      allow.guest().to(["create", "read", "update", "delete"]),
      allow.owner(),
    ]),

  // ============================================
  // GENERATED RECIPES - AI-generated brew recipes
  // Stored as markdown in private S3 and indexed here for ownership/listing
  // ============================================
  GeneratedRecipe: a
    .model({
      userId: a.string().required(),
      journalEntryId: a.string().required(),
      sourceBatchId: a.string(),
      chatSessionIds: a.string().array(),

      title: a.string().required(),
      recipeName: a.string().required(),
      summary: a.string(),
      fileName: a.string().required(),
      s3Key: a.string().required(),
      isFavorite: a.boolean().default(false),

      generatedAt: a.datetime(),
    })
    .secondaryIndexes((index) => [index("userId"), index("journalEntryId")])
    .authorization((allow) => [allow.owner()]),

  // ============================================
  // GEMINI AI - Custom queries via Lambda
  // ============================================
  gemmaChat: a
    .query()
    .arguments({
      messages: a.string().array().required(), // JSON stringified messages
      systemPrompt: a.string(),
      deviceId: a.string(), // anonymous daily quota key from mobile/web clients
      maxOutputTokens: a.integer(), // optional override; normal chat defaults lower, recipe generation asks for more
    })
    .returns(a.string()) // JSON response
    .authorization((allow) => [
      allow.guest(),
      allow.authenticated(),
      allow.publicApiKey(),
    ])
    .handler(a.handler.function(geminiApi)),

  geminiVision: a
    .query()
    .arguments({
      imageBase64: a.string().required(),
      prompt: a.string(),
    })
    .returns(a.string()) // JSON response
    .authorization((allow) => [
      allow.guest(),
      allow.authenticated(),
      allow.publicApiKey(),
    ])
    .handler(a.handler.function(geminiApi)),

  extractJournalFields: a
    .query()
    .arguments({
      messages: a.string().array().required(), // JSON stringified messages
    })
    .returns(a.string()) // JSON response with extracted fields
    .authorization((allow) => [
      allow.guest(),
      allow.authenticated(),
      allow.publicApiKey(),
    ])
    .handler(a.handler.function(geminiApi)),

  // ============================================
  // AI MODEL ENDPOINT SETTINGS - admin group only (story A1)
  // Responses are JSON strings. No operation returns a key or header value.
  // ============================================
  adminGetModelRouting: a
    .query()
    .returns(a.string())
    .authorization((allow) => [allow.groups(["admin"])])
    .handler(a.handler.function(modelAdmin)),

  adminListModelRoutingAudit: a
    .query()
    .arguments({
      limit: a.integer(),
      nextToken: a.string(),
    })
    .returns(a.string())
    .authorization((allow) => [allow.groups(["admin"])])
    .handler(a.handler.function(modelAdmin)),

  adminSaveModelRoute: a
    .mutation()
    .arguments({
      route: a.string().required(), // signedInChat | guestChat | vision | extraction
      endpoints: a.string().required(), // JSON list, primary first
      expectedVersion: a.integer().required(),
    })
    .returns(a.string())
    .authorization((allow) => [allow.groups(["admin"])])
    .handler(a.handler.function(modelAdmin)),

  adminSetEndpointSecret: a
    .mutation()
    .arguments({
      endpointId: a.string().required(),
      kind: a.string().required(), // api-key | cf-access-client-id | cf-access-client-secret
      value: a.string().required(),
    })
    .returns(a.string())
    .authorization((allow) => [allow.groups(["admin"])])
    .handler(a.handler.function(modelAdmin)),

  adminClearEndpointSecret: a
    .mutation()
    .arguments({
      endpointId: a.string().required(),
      kind: a.string().required(),
    })
    .returns(a.string())
    .authorization((allow) => [allow.groups(["admin"])])
    .handler(a.handler.function(modelAdmin)),

  // Story A5: the "show the model name in chat" switch. One global setting,
  // stored beside the routes; each change is audited. Chat and image
  // responses carry the value, so there is no public read.
  adminSetShowModelLabel: a
    .mutation()
    .arguments({
      show: a.boolean().required(),
      expectedVersion: a.integer().required(),
    })
    .returns(a.string())
    .authorization((allow) => [allow.groups(["admin"])])
    .handler(a.handler.function(modelAdmin)),

  // Test button (story A2): one small request to a saved OpenAI-compatible
  // endpoint. Runs in the chat Lambda, the only role that can read keys.
  // Returns only a status class and an error type.
  adminTestModelEndpoint: a
    .mutation()
    .arguments({
      route: a.string().required(),
      endpointId: a.string().required(),
    })
    .returns(a.string())
    .authorization((allow) => [allow.groups(["admin"])])
    .handler(a.handler.function(geminiApi)),

  // ============================================
  // COFFEE SHOPS - Nearby specialty shop lookup
  // ============================================
  searchCoffeeShops: a
    .query()
    .arguments({
      latitude: a.float().required(),
      longitude: a.float().required(),
    })
    .returns(a.string()) // JSON response
    .authorization((allow) => [
      allow.guest(),
      allow.authenticated(),
      allow.publicApiKey(),
    ])
    .handler(a.handler.function(coffeeShops)),
});

export type Schema = ClientSchema<typeof schema>;

export const data = defineData({
  schema,
  authorizationModes: {
    defaultAuthorizationMode: "apiKey",
    apiKeyAuthorizationMode: {
      // AppSync API keys max out at 365 days. Keep this as a fallback for
      // older clients that still send apiKey while guest IAM is rolled out.
      expiresInDays: 365,
    },
  },
});
