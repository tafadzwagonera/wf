/**
 * Search for available Jira tickets
 */

import { NestFactory } from '@nestjs/core';
import { AppModule } from '../../src/app.module';
import { JiraService } from '../../src/integrations/jira/jira.service';
import { colors } from './support/colors';

function printTicket(index: number, ticket: any): void {
  console.log(colors.bold(`${index + 1}. ${ticket.key}:`), colors.white(ticket.summary));
  console.log(colors.gray(`   Status: ${ticket.status} | Type: ${ticket.issueType}`));
  console.log(colors.gray(`   Created: ${ticket.created.toLocaleDateString()}`));
  console.log();
}

async function searchAndPrint(jiraService: JiraService): Promise<void> {
  const tickets = await jiraService.searchTickets({
    jql: 'assignee = currentUser() OR reporter = currentUser() ORDER BY created DESC',
    maxResults: 10,
  });
  console.log(colors.bold(`Found ${tickets.length} recent tickets:\n`));
  for (const [index, ticket] of tickets.entries()) {
    printTicket(index, ticket);
  }
}

async function main(): Promise<void> {
  console.log(colors.bold(colors.cyan('\n🔍 Searching for available tickets...\n')));
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
  try {
    const jiraService = app.get(JiraService);
    await searchAndPrint(jiraService);
  } catch (error: any) {
    console.error(colors.red('✗ Error:'), error.message);
    if (error.details) {
      console.error(colors.gray('Details:'), JSON.stringify(error.details, null, 2));
    }
  } finally {
    await app.close();
  }
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
