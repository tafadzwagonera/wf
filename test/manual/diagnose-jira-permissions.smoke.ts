/**
 * Diagnose Jira API token permissions
 */

import { NestFactory } from '@nestjs/core';
import { AppModule } from '../../src/app.module';
import { JiraService } from '../../src/integrations/jira/jira.service';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { colors } from './support/colors';

function logConfig(baseUrl: string, email: string, apiToken: string): void {
  console.log(colors.bold('Configuration:'));
  console.log(colors.gray('Base URL:'), colors.white(baseUrl));
  console.log(colors.gray('Email:'), colors.white(email));
  console.log(colors.gray('Token:'), colors.white(apiToken?.substring(0, 10) + '...'));
  console.log();
}

async function testCurrentUser(baseUrl: string, headers: any): Promise<void> {
  console.log(colors.bold('Test 1: Get current user info'));
  try {
    const response = await axios.get(`${baseUrl}/rest/api/3/myself`, { headers });
    console.log(colors.green('✓ Success'));
    console.log(colors.gray('  User:'), colors.white(response.data.displayName));
    console.log(colors.gray('  Email:'), colors.white(response.data.emailAddress));
    console.log(colors.gray('  Account ID:'), colors.white(response.data.accountId));
    console.log();
  } catch (error: any) {
    console.log(colors.red('✗ Failed:'), error.response?.status, error.message);
    console.log();
  }
}

async function checkKeyPermissions(response: any): Promise<void> {
  const keyPerms = ['BROWSE_PROJECTS', 'CREATE_ISSUES', 'EDIT_ISSUES'];
  for (const perm of keyPerms) {
    const hasPerm = response.data.permissions[perm]?.havePermission;
    console.log(colors.gray(`  ${perm}:`), hasPerm ? colors.green('✓') : colors.red('✗'));
  }
}

async function handlePermissionsSuccess(response: any): Promise<void> {
  console.log(colors.green('✓ Success'));
  console.log(colors.gray('  Permissions:'), Object.keys(response.data.permissions).length);
  await checkKeyPermissions(response);
  console.log();
}

async function handlePermissionsFail(error: any): Promise<void> {
  console.log(colors.red('✗ Failed:'), error.response?.status, error.message);
  console.log();
}

async function testPermissions(baseUrl: string, headers: any): Promise<void> {
  console.log(colors.bold('Test 2: Get user permissions'));
  try {
    const response = await axios.get(`${baseUrl}/rest/api/3/mypermissions`, { headers });
    await handlePermissionsSuccess(response);
  } catch (error: any) {
    await handlePermissionsFail(error);
  }
}

async function handleTicketSuccess(response: any): Promise<void> {
  console.log(colors.green('✓ Success! Ticket found'));
  console.log(colors.gray('  Key:'), colors.white(response.data.key));
  console.log(colors.gray('  Summary:'), colors.white(response.data.fields.summary));
  console.log(colors.gray('  Status:'), colors.white(response.data.fields.status.name));
  console.log();
}

async function handleTicketFail(error: any): Promise<void> {
  console.log(colors.red('✗ Failed:'), error.response?.status);
  if (error.response?.data) {
    console.log(colors.red('  Error:'), error.response.data.errorMessages?.join(', '));
  }
  console.log();
}

async function testAccessTicket(baseUrl: string, headers: any): Promise<void> {
  console.log(colors.bold('Test 3: Access PROJ-2971 directly'));
  try {
    const response = await axios.get(`${baseUrl}/rest/api/3/issue/PROJ-2971`, { headers });
    await handleTicketSuccess(response);
  } catch (error: any) {
    await handleTicketFail(error);
  }
}

async function handleJqlResponse(response: any): Promise<void> {
  console.log(colors.gray('  Response:'), JSON.stringify(response.data, null, 2).substring(0, 500));
  console.log(colors.gray('  Total found:'), colors.white(response.data.total));
  if (response.data.issues && response.data.issues.length > 0) {
    const issue = response.data.issues[0];
    console.log(colors.gray('  Key:'), colors.white(issue.key));
    console.log(colors.gray('  Summary:'), colors.white(issue.fields?.summary));
  }
}

async function handleJqlFail(error: any): Promise<void> {
  console.log(colors.red('✗ Failed:'), error.response?.status);
  if (error.response?.data) {
    console.log(colors.red('  Error:'), error.response.data.errorMessages?.join(', '));
  }
  console.log();
}

async function testJqlSearch(baseUrl: string, headers: any): Promise<void> {
  console.log(colors.bold('Test 4: Search with simple JQL (key = PROJ-2971)'));
  try {
    const response = await axios.post(
      `${baseUrl}/rest/api/3/search/jql`,
      { jql: 'key = PROJ-2971', maxResults: 1, fields: ['summary', 'status'] },
      { headers }
    );
    console.log(colors.green('✓ Success'));
    await handleJqlResponse(response);
    console.log();
  } catch (error: any) {
    await handleJqlFail(error);
  }
}

async function testListProjects(baseUrl: string, headers: any): Promise<void> {
  console.log(colors.bold('Test 5: List accessible projects'));
  try {
    const response = await axios.get(`${baseUrl}/rest/api/3/project`, { headers });
    console.log(colors.green('✓ Success'));
    console.log(colors.gray('  Projects found:'), colors.white(response.data.length));
    for (const project of response.data.slice(0, 5)) {
      console.log(colors.gray(`  - ${project.key}:`), colors.white(project.name));
    }
    console.log();
  } catch (error: any) {
    console.log(colors.red('✗ Failed:'), error.response?.status, error.message);
    console.log();
  }
}

async function setupJiraHeaders(configService: ConfigService): Promise<{ baseUrl: string; headers: any }> {
  const baseUrl = configService.get('jira.baseUrl');
  const email = configService.get('jira.email');
  const apiToken = configService.get('jira.apiToken');
  const auth = Buffer.from(`${email}:${apiToken}`).toString('base64');
  const headers = {
    Authorization: `Basic ${auth}`,
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };
  logConfig(baseUrl, email, apiToken);
  return { baseUrl, headers };
}

async function runAllTests(baseUrl: string, headers: any): Promise<void> {
  await testCurrentUser(baseUrl, headers);
  await testPermissions(baseUrl, headers);
  await testAccessTicket(baseUrl, headers);
  await testJqlSearch(baseUrl, headers);
  await testListProjects(baseUrl, headers);
}

async function main(): Promise<void> {
  console.log(colors.bold(colors.cyan('\n🔍 Diagnosing Jira API Permissions\n')));
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn'],
  });
  const configService = app.get(ConfigService);
  const { baseUrl, headers } = await setupJiraHeaders(configService);
  await runAllTests(baseUrl, headers);
  await app.close();
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
