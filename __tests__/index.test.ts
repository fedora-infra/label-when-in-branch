import * as core from "@actions/core"
import * as github from "@actions/github"
import { detectForgejo, run } from "../src/index"

jest.mock("@actions/core")
jest.mock("@actions/github", () => ({
  context: {
    eventName: "push",
    ref: "refs/heads/stg",
    repo: { owner: "fedora", repo: "packager_dashboard" },
    payload: {}
  },
  getOctokit: jest.fn()
}))

const mockedCore = jest.mocked(core)
const mockedGithub = jest.mocked(github)

interface MockOctokit {
  paginate: jest.Mock & { iterator: jest.Mock }
  request: jest.Mock
  rest: {
    repos: {
      compareCommitsWithBasehead: jest.Mock
      listPullRequestsAssociatedWithCommit: jest.Mock
    }
    issues: {
      listLabelsForRepo: jest.Mock
      createLabel: jest.Mock
      addLabels: jest.Mock
    }
  }
}

function createMockOctokit(): MockOctokit {
  const paginate = Object.assign(jest.fn(), { iterator: jest.fn() })
  return {
    paginate,
    request: jest.fn(),
    rest: {
      repos: {
        compareCommitsWithBasehead: jest.fn(),
        listPullRequestsAssociatedWithCommit: jest.fn()
      },
      issues: {
        listLabelsForRepo: jest.fn(),
        createLabel: jest.fn(),
        addLabels: jest.fn()
      }
    }
  }
}

function setInputs(inputs: Record<string, string | boolean>): void {
  mockedCore.getInput.mockImplementation((name: string): string => {
    const value = inputs[name]
    return typeof value === "string" ? value : ""
  })
  mockedCore.getBooleanInput.mockImplementation((name: string): boolean => {
    const value = inputs[name]
    if (typeof value === "boolean") return value
    return value === "true"
  })
}

describe("detectForgejo", () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it("detects Forgejo via GITEA_ACTIONS or FORGEJO_ACTIONS", () => {
    expect(detectForgejo("auto", { GITEA_ACTIONS: "true" })).toBe(true)
    expect(detectForgejo("auto", { FORGEJO_ACTIONS: "true" })).toBe(true)
  })

  it("detects Forgejo via /api/v1 and treats GHES /api/v3 as GitHub", () => {
    expect(
      detectForgejo("auto", {
        GITHUB_API_URL: "https://forge.fedoraproject.org/api/v1"
      })
    ).toBe(true)
    expect(
      detectForgejo("auto", {
        GITHUB_API_URL: "https://github.company.com/api/v3"
      })
    ).toBe(false)
    expect(
      detectForgejo("auto", { GITHUB_API_URL: "https://api.github.com" })
    ).toBe(false)
  })

  it("respects explicit server_type overrides and warns on unknown values", () => {
    expect(detectForgejo("forgejo", {})).toBe(true)
    expect(detectForgejo("gitea", {})).toBe(true)
    expect(detectForgejo("github", { GITEA_ACTIONS: "true" })).toBe(false)

    expect(detectForgejo("bitbucket", {})).toBe(false)
    expect(mockedCore.warning).toHaveBeenCalledWith(
      expect.stringContaining('Unrecognized server_type "bitbucket"')
    )
  })
})

describe("run", () => {
  const originalEnv = process.env
  let mockOctokit: MockOctokit

  beforeEach(() => {
    jest.clearAllMocks()
    process.env = { ...originalEnv }
    delete process.env.GITEA_ACTIONS
    delete process.env.FORGEJO_ACTIONS
    delete process.env.GITHUB_API_URL

    mockOctokit = createMockOctokit()
    mockedGithub.getOctokit.mockReturnValue(mockOctokit as never)
    mockedGithub.context.eventName = "push"
    mockedGithub.context.ref = "refs/heads/stg"
    mockedGithub.context.payload = {
      before: "1111111111111111111111111111111111111111",
      after: "2222222222222222222222222222222222222222"
    }
  })

  afterAll(() => {
    process.env = originalEnv
  })

  it("matches closed PRs on Forgejo and applies integer label IDs", async () => {
    process.env.GITHUB_API_URL = "https://forge.fedoraproject.org/api/v1"
    process.env.FORGEJO_ACTIONS = "true"
    setInputs({
      branch: "stg",
      label: "deployed:staging",
      token: "test-token",
      exclude_bots: "true",
      server_type: "auto"
    })

    mockOctokit.paginate.iterator.mockImplementation((endpoint: unknown) => {
      if (endpoint === mockOctokit.rest.repos.compareCommitsWithBasehead) {
        return (async function* () {
          yield {
            data: {
              commits: [
                {
                  sha: "merge-sha-1",
                  commit: { message: "Merge PR, closes #42" }
                }
              ]
            }
          }
        })()
      }
      return (async function* () {
        yield {
          data: [
            {
              number: 99,
              merge_commit_sha: "merge-sha-1",
              base: { ref: "main" }
            },
            {
              number: 100,
              merge_commit_sha: "merge-sha-1",
              base: { ref: "stg" }
            }
          ]
        }
      })()
    })

    mockOctokit.paginate.mockResolvedValue([])
    mockOctokit.rest.issues.createLabel.mockResolvedValue({
      data: { id: 777, name: "deployed:staging" }
    })

    await run()

    expect(mockedGithub.getOctokit).toHaveBeenCalledWith("test-token", {
      baseUrl: "https://forge.fedoraproject.org/api/v1"
    })
    expect(mockOctokit.paginate.iterator).toHaveBeenCalledWith(
      "GET /repos/{owner}/{repo}/pulls",
      {
        owner: "fedora",
        repo: "packager_dashboard",
        state: "closed",
        sort: "recentclose",
        limit: 50
      }
    )
    expect(mockOctokit.rest.issues.createLabel).toHaveBeenCalledWith({
      owner: "fedora",
      repo: "packager_dashboard",
      name: "deployed:staging",
      color: "#ededed"
    })
    expect(mockOctokit.request).toHaveBeenCalledWith({
      method: "POST",
      url: "/repos/{owner}/{repo}/issues/{issue_number}/labels",
      owner: "fedora",
      repo: "packager_dashboard",
      issue_number: 100,
      labels: [777]
    })
    expect(mockOctokit.request).toHaveBeenCalledWith({
      method: "POST",
      url: "/repos/{owner}/{repo}/issues/{issue_number}/labels",
      owner: "fedora",
      repo: "packager_dashboard",
      issue_number: 42,
      labels: [777]
    })
  })

  it("uses existing label casing on GitHub and omits color on createLabel", async () => {
    setInputs({
      branch: "stg",
      label: "deployed:staging",
      token: "gh-token",
      exclude_bots: "true",
      server_type: "github"
    })

    mockOctokit.paginate.iterator.mockImplementation(async function* () {
      yield {
        data: {
          commits: [
            {
              sha: "bot-sha",
              author: { type: "Bot" },
              commit: { message: "Bump deps, fixes #10" }
            },
            {
              sha: "human-sha",
              author: { type: "User" },
              commit: { message: "Fix bug, fixes #11" }
            }
          ]
        }
      }
    })
    mockOctokit.rest.repos.listPullRequestsAssociatedWithCommit.mockResolvedValue(
      { data: [{ number: 55 }] }
    )
    mockOctokit.paginate.mockResolvedValue([
      { id: 1, name: "Deployed:Staging" }
    ])

    await run()

    expect(
      mockOctokit.rest.repos.listPullRequestsAssociatedWithCommit
    ).toHaveBeenCalledTimes(1)
    expect(
      mockOctokit.rest.repos.listPullRequestsAssociatedWithCommit
    ).toHaveBeenCalledWith({
      owner: "fedora",
      repo: "packager_dashboard",
      commit_sha: "human-sha"
    })
    expect(mockOctokit.rest.issues.createLabel).not.toHaveBeenCalled()
    expect(mockOctokit.rest.issues.addLabels).toHaveBeenCalledWith({
      owner: "fedora",
      repo: "packager_dashboard",
      issue_number: 55,
      labels: ["Deployed:Staging"]
    })
    expect(mockOctokit.rest.issues.addLabels).toHaveBeenCalledWith({
      owner: "fedora",
      repo: "packager_dashboard",
      issue_number: 11,
      labels: ["Deployed:Staging"]
    })
  })
})
