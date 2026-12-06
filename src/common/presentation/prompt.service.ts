import { Injectable } from '@nestjs/common';
import { colors } from './theme';
import inquirer from 'inquirer';

type Choice<T> = { name: string; value: T };
type Validate<T> = (value: T) => true | string;
type PromptKind = 'list' | 'confirm' | 'input' | 'checkbox' | 'editor';

interface BasePromptOptions<TAnswer = unknown> {
  message: string;
  prefix?: string;
  default?: TAnswer;
  validate?: Validate<TAnswer>;
}

export interface SelectOptions<T extends string> extends BasePromptOptions<T> {
  choices: Array<Choice<T>>;
}

export type ConfirmOptions = BasePromptOptions<boolean>;

export type TextOptions = BasePromptOptions<string>;

export interface CheckboxOptions<T extends string> extends BasePromptOptions<T[]> {
  choices: Array<Choice<T>>;
}

const defaultPrefix = ' ';

export const questionMarkPrefix = colors.green('?');

@Injectable()
export class PromptService {
  select<T extends string>(options: SelectOptions<T>): Promise<T> {
    return this.ask<T>('list', options);
  }

  confirm(options: ConfirmOptions): Promise<boolean> {
    return this.ask<boolean>('confirm', options);
  }

  input(options: TextOptions): Promise<string> {
    return this.ask<string>('input', options);
  }

  checkbox<T extends string>(options: CheckboxOptions<T>): Promise<T[]> {
    return this.ask<T[]>('checkbox', options);
  }

  editor(options: TextOptions): Promise<string> {
    return this.ask<string>('editor', options);
  }

  private async ask<T>(type: PromptKind, options: BasePromptOptions): Promise<T> {
    const { answer } = await inquirer.prompt<{ answer: T }>([
      { ...options, type, name: 'answer', prefix: options.prefix ?? defaultPrefix },
    ]);
    return answer;
  }
}
