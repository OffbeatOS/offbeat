/** Look shared by the parts of Settings, Lists. */
export const listStyles = `
  :host {
    display: flex;
    flex-direction: column;
    gap: 20px;
  }

  h3 {
    font-size: 17px;
    font-weight: 600;
  }

  h4 {
    margin: 0;
    font-size: 14px;
    font-weight: 600;
  }

  ul {
    list-style: none;
    margin: 0;
    padding: 0;
  }

  .rows {
    border-top: 1px solid var(--divider);
  }

  .rows > li {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px 14px;
    padding: 12px 0;
    border-bottom: 1px solid var(--divider);
  }

  .what {
    flex: 1 1 220px;
    display: flex;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
    font-size: 14px;
    font-weight: 500;
    line-height: 1.4;
    overflow-wrap: anywhere;
  }

  .note {
    font-size: 13px;
    font-weight: 400;
    line-height: 1.5;
    color: var(--text-3);
    overflow-wrap: anywhere;
  }

  .error {
    font-size: 13px;
    line-height: 1.45;
    color: var(--status-failed);
    overflow-wrap: anywhere;
  }

  .actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }

  .part {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .start {
    align-self: flex-start;
  }

  .text-link {
    color: var(--text-2);
    text-decoration: underline;
    text-underline-offset: 2px;
  }
`;
