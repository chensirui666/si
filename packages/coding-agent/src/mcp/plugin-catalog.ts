interface PluginCopy {
  name: string;
  description: string;
  examples: string[];
  capabilities: string[];
}

export type OfficialPlugin = PluginCopy & {
  id: string;
  publisher: string;
  homepage: string;
  english: PluginCopy;
} & ({ transport: 'http'; url: string } | { transport: 'stdio' });

export type OfficialPluginView = OfficialPlugin & {
  installedServerId?: string;
  installation?: {
    status: 'preparing' | 'dependency_required' | 'authorization_required' | 'authorizing' | 'connecting' | 'failed';
    attemptId: string;
    failure?: 'check' | 'authorization' | 'connection' | 'dependency';
    reason?: 'expired' | 'denied' | 'insufficient_scope';
    error?: string;
  };
};

const app = (id: string, name: string, url: string, homepage: string,
  chinese: [description: string, example: string, capability: string],
  english: [description: string, example: string, capability: string]): OfficialPlugin => ({
  id, name, publisher: name, url, homepage, transport: 'http',
  description: chinese[0], examples: [chinese[1]], capabilities: [chinese[2]],
  english: { name, description: english[0], examples: [english[1]], capabilities: [english[2]] },
});

export const officialPlugins: readonly OfficialPlugin[] = [
  {
    id: 'browser', name: '浏览器操控', publisher: 'Microsoft', homepage: 'https://playwright.dev/',
    transport: 'stdio', description: '在独立的 Chromium 浏览器中打开和验证网页。',
    examples: ['打开本地开发页面，保存一条表单记录并确认页面反馈。'],
    capabilities: ['打开网页并管理标签页', '点击、输入与检查页面', '读取页面状态并截图'],
    english: {
      name: 'Browser control', description: 'Open and verify pages in an isolated Chromium browser.',
      examples: ['Open a local development page, save a form entry and verify the result.'],
      capabilities: ['Open pages and manage tabs', 'Click, type and inspect pages', 'Read page state and capture screenshots'],
    },
  },
  app('notion', 'Notion', 'https://mcp.notion.com/mcp', 'https://www.notion.com/',
    ['搜索和读取获准的 Notion 工作区内容。', '找到产品规范并查看具体页面。', '搜索工作区和读取页面'],
    ['Search and read content in an authorized Notion workspace.', 'Find a product spec and read its page.', 'Workspace search and page reading']),
  app('vercel', 'Vercel', 'https://mcp.vercel.com', 'https://vercel.com/',
    ['查看 Vercel 项目和部署。', '查看测试项目最近一次部署的状态。', '查询项目、部署和日志'],
    ['Inspect Vercel projects and deployments.', 'Check the latest deployment for a test project.', 'Project, deployment and log lookup']),
  app('linear', 'Linear', 'https://mcp.linear.app/mcp', 'https://linear.app/',
    ['在 Linear 工作区查找工单和项目。', '读取测试工单的状态和描述。', '搜索工单和查看项目'],
    ['Find issues and projects in a Linear workspace.', 'Read a test issue’s status and description.', 'Issue search and project lookup']),
  app('sentry', 'Sentry', 'https://mcp.sentry.dev/mcp', 'https://sentry.io/',
    ['查询 Sentry 项目中的错误。', '打开一条已知错误并查看发生情况。', '搜索错误和查看事件'],
    ['Look up errors in a Sentry project.', 'Open a known error and inspect its occurrence.', 'Issue search and event reading']),
  app('supabase', 'Supabase', 'https://mcp.supabase.com/mcp?read_only=true', 'https://supabase.com/',
    ['以只读模式查看 Supabase 项目和数据库。', '列出测试数据库中的表结构。', '读取表结构和执行只读查询'],
    ['Inspect Supabase projects and databases in read-only mode.', 'List table schemas in a test database.', 'Schema lookup and read-only queries']),
  app('clickup', 'ClickUp', 'https://mcp.clickup.com/mcp', 'https://clickup.com/',
    ['在 ClickUp 工作区查找和查看任务。', '搜索并查看获准空间的一条任务。', '搜索工作区和读取任务'],
    ['Find and inspect tasks in a ClickUp workspace.', 'Search for a task in an authorized space.', 'Workspace search and task reading']),
  app('gitlab', 'GitLab.com', 'https://gitlab.com/api/v4/mcp', 'https://about.gitlab.com/',
    ['读取 GitLab.com 项目、工单和合并请求。', '查看测试组内一条合并请求的详情。', '查询项目、工单和合并请求'],
    ['Read projects, issues and merge requests on GitLab.com.', 'Check a merge request in a test group.', 'Project, issue and merge request lookup']),
  app('atlassian', 'Atlassian', 'https://mcp.atlassian.com/v2/mcp', 'https://www.atlassian.com/',
    ['在获准站点读取 Jira 工单和 Confluence 页面。', '查找一个 Jira 工单及其关联页面。', '搜索 Jira 和 Confluence'],
    ['Read Jira issues and Confluence pages in an authorized site.', 'Find a Jira issue and its linked page.', 'Jira and Confluence search']),
  app('cloudflare', 'Cloudflare', 'https://mcp.cloudflare.com/mcp', 'https://www.cloudflare.com/',
    ['通过 Cloudflare MCP 查询已授权账户资源。', '查看测试账户中的一个配置项。', '搜索接口和读取获准资源'],
    ['Query authorized account resources through Cloudflare MCP.', 'Inspect a setting in a test account.', 'API search and authorized resource lookup']),
  app('stripe', 'Stripe', 'https://mcp.stripe.com', 'https://stripe.com/',
    ['读取获准的 Stripe 业务记录。', '在 Stripe 测试环境中查找一条记录。', '查询客户、支付与账单记录'],
    ['Read authorized Stripe records.', 'Look up a record in a Stripe test environment.', 'Customer, payment and billing lookup']),
];
