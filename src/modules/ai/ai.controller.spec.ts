import { PERMISSIONS_KEY } from '../permissions/decorators/require-permissions.decorator';
import { AI_ASSISTANT, AiController } from './ai.controller';

/** The whole assistant (chat + conversations) is gated by its own permission. */
describe('AiController permissions', () => {
  it('requires ai_assistant.view on the controller', () => {
    expect(Reflect.getMetadata(PERMISSIONS_KEY, AiController)).toEqual([
      AI_ASSISTANT,
    ]);
    expect(AI_ASSISTANT).toBe('ai_assistant.view');
  });

  it('no handler overrides it', () => {
    for (const name of Object.getOwnPropertyNames(AiController.prototype)) {
      if (name === 'constructor') continue;
      const handler = (
        AiController.prototype as unknown as Record<string, object>
      )[name];
      expect(Reflect.getMetadata(PERMISSIONS_KEY, handler)).toBeUndefined();
    }
  });
});
