import test from "ava"
import { setTimeout } from "node:timers/promises"
import { getTestPostgresDatabaseFactory } from "~/index"
import { countDatabaseTemplates } from "./utils/count-database-templates"

test("beforeTemplateIsBaked", async (t) => {
  let wasHookCalled = false

  type TestFactoryParams = {
    tableName: string
  }

  const getTestServer = getTestPostgresDatabaseFactory<TestFactoryParams>({
    postgresVersion: process.env.POSTGRES_VERSION,
    workerDedupeKey: "beforeTemplateIsBaked",
    beforeTemplateIsBaked: async ({
      connection: { pool },
      params: { tableName },
    }) => {
      wasHookCalled = true
      await pool.query(`CREATE TABLE "${tableName}" ("id" SERIAL PRIMARY KEY)`)
    },
  })

  const { pool } = await getTestServer(t, { tableName: "foo" })

  t.true(wasHookCalled)
  await t.notThrowsAsync(async () => await pool.query('SELECT * FROM "foo"'))
})

test("beforeTemplateIsBaked (params are de-duped)", async (t) => {
  type TestFactoryParams = {
    tableName: string
  }

  const getTestServer = getTestPostgresDatabaseFactory<TestFactoryParams>({
    postgresVersion: process.env.POSTGRES_VERSION,
    workerDedupeKey: "beforeTemplateIsBakedDedupeParams",
    beforeTemplateIsBaked: async ({
      connection: { pool },
      params: { tableName },
    }) => {
      await pool.query(`CREATE TABLE "${tableName}" ("id" SERIAL PRIMARY KEY)`)
    },
  })

  // Create first template
  await Promise.all([
    getTestServer(t, { tableName: "foo" }),
    // Re-use created template
    getTestServer(t, { tableName: "foo" }),
    // Create second template
    getTestServer(t, { tableName: "bar" }),
  ])

  const { pool } = await getTestServer(t, { tableName: "foo" })
  // Should have created two templates
  t.is(await countDatabaseTemplates(pool), 2)
})

test("beforeTemplateIsBaked (get result of hook)", async (t) => {
  type TestFactoryParams = {
    tableName: string
  }

  const getTestServer = getTestPostgresDatabaseFactory<TestFactoryParams>({
    postgresVersion: process.env.POSTGRES_VERSION,
    workerDedupeKey: "beforeTemplateIsBakedHookResult",
    beforeTemplateIsBaked: async ({ params: { tableName } }) => {
      return { tableName }
    },
  })

  t.like(await getTestServer(t, { tableName: "foo" }), {
    beforeTemplateIsBakedResult: { tableName: "foo" },
  })

  t.like(await getTestServer(t, { tableName: "bar" }), {
    beforeTemplateIsBakedResult: { tableName: "bar" },
  })

  t.like(await getTestServer(t, { tableName: "foo" }), {
    beforeTemplateIsBakedResult: { tableName: "foo" },
  })
})

test("beforeTemplateIsBaked (if hook throws, worker doesn't crash)", async (t) => {
  const getTestServer = getTestPostgresDatabaseFactory({
    postgresVersion: process.env.POSTGRES_VERSION,
    workerDedupeKey: "beforeTemplateIsBakedHookThrows",
    beforeTemplateIsBaked: async () => {
      throw new Error("foo")
    },
  })

  await t.throwsAsync(
    async () => {
      await getTestServer(t)
    },
    {
      message: /foo/,
    }
  )
})

test("rejects database requests made from the bake hook without blocking other test requests", async (t) => {
  let enterHook!: () => void
  let continueHook!: () => void
  const hookEntered = new Promise<void>((resolve) => {
    enterHook = resolve
  })
  const hookCanContinue = new Promise<void>((resolve) => {
    continueHook = resolve
  })

  const getTestServer = getTestPostgresDatabaseFactory({
    postgresVersion: process.env.POSTGRES_VERSION,
    workerDedupeKey: "beforeTemplateIsBakedNestedRequest",
    beforeTemplateIsBaked: async () => {
      enterHook()
      await hookCanContinue
      const controller = new AbortController()
      try {
        await t.throwsAsync(
          Promise.race([
            getTestServer(t),
            setTimeout(2000, undefined, { signal: controller.signal }).then(
              () => {
                throw new Error("Nested database request did not fail promptly")
              }
            ),
          ]),
          { message: /getTestDatabase.*beforeTemplateIsBaked/ }
        )
      } finally {
        controller.abort()
      }
    },
  })

  const first = getTestServer(t)
  try {
    await Promise.race([hookEntered, first])
    const second = getTestServer(t)
    continueHook()

    const databases = await Promise.all([first, second])
    t.not(databases[0].database, databases[1].database)
  } finally {
    continueHook()
  }
})

test("beforeTemplateIsBaked (propagates error that isn't serializable)", async (t) => {
  const getTestServer = getTestPostgresDatabaseFactory({
    postgresVersion: process.env.POSTGRES_VERSION,
    workerDedupeKey: "beforeTemplateIsBakedHookThrowsNonSerializable",
    beforeTemplateIsBaked: async () => {
      const error = new Error("foo")
      // Typed arrays aren't serializable
      ;(error as any).bar = new Uint16Array(1)
      throw error
    },
  })

  await t.throwsAsync(
    async () => {
      await getTestServer(t)
    },
    {
      message: /foo/,
    }
  )
})

test("beforeTemplateIsBaked (result isn't serializable)", async (t) => {
  type HookReturn = {
    type: "function" | "date" | null
  }

  const getTestServer = getTestPostgresDatabaseFactory<HookReturn>({
    postgresVersion: process.env.POSTGRES_VERSION,
    workerDedupeKey: "beforeTemplateIsBakedHookNonSerializable",
    beforeTemplateIsBaked: async ({ params: { type } }) => {
      if (type === "function") {
        return {
          foo: () => "bar",
        }
      }

      if (type === "date") {
        return {
          foo: new Date(),
        }
      }

      return {
        foo: null,
      }
    },
  })

  // Should throw error with clear message
  await t.throwsAsync(
    async () => {
      await getTestServer(t, { type: "function" })
    },
    {
      message: /could not be serialized/,
    }
  )

  // Can return a date
  const { beforeTemplateIsBakedResult } = await getTestServer(t, {
    type: "date",
  })
  t.true(beforeTemplateIsBakedResult.foo instanceof Date)

  // Can return null
  const { beforeTemplateIsBakedResult: result } = await getTestServer(t, {
    type: null,
  })
  t.is(result.foo, null)
})

test("beforeTemplateIsBaked with manual template build", async (t) => {
  const getTestDatabase = getTestPostgresDatabaseFactory({
    postgresVersion: process.env.POSTGRES_VERSION,
    workerDedupeKey: "beforeTemplateIsBakedHookManualTemplateBuild",
    beforeTemplateIsBaked: async ({
      connection: { pool },
      manuallyBuildAdditionalTemplate,
    }) => {
      await pool.query(`CREATE TABLE "bar" ("id" SERIAL PRIMARY KEY)`)

      const fooTemplateBuilder = await manuallyBuildAdditionalTemplate()
      await fooTemplateBuilder.connection.pool.query(
        `CREATE TABLE "foo" ("id" SERIAL PRIMARY KEY)`
      )
      const { templateName: fooTemplateName } =
        await fooTemplateBuilder.finish()

      return { fooTemplateName }
    },
  })

  const barDatabase = await getTestDatabase(t)
  t.truthy(barDatabase.beforeTemplateIsBakedResult.fooTemplateName)

  const fooDatabase = await getTestDatabase.fromTemplate(
    t,
    barDatabase.beforeTemplateIsBakedResult.fooTemplateName
  )

  await t.notThrowsAsync(async () => {
    await fooDatabase.pool.query('SELECT * FROM "foo"')
  }, "foo table should exist on database manually created from template")

  await t.throwsAsync(async () => {
    await fooDatabase.pool.query('SELECT * FROM "bar"')
  })
})
