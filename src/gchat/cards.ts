// Google Chat cardsV2 builders: read-only needs_you mirror, interactive questions, and locked patches.
// Enforces conservative 28 KB serialized size and 90-widget budgets.

export const MAX_CARD_BYTES = 28_000
export const MAX_CARD_WIDGETS = 90

export type CardDecisionOption = {
  label: string
  detail?: string
  recommended?: boolean
}

export type CardDecision = {
  question: string
  multi?: boolean
  options: CardDecisionOption[]
}

export type NeedsYouCardParams = {
  cardId: string
  itemNumber: number
  title: string
  botName: string
  hostLabel: string
  decisions: CardDecision[]
  questionText?: string
  footerHint?: string
}

export type InteractiveCardParams = {
  cardId: string
  revision: number
  title: string
  botName: string
  subtitle?: string
  decisions: CardDecision[]
  allowFreeTextHint?: boolean
}

export type LockedCardStatus =
  | 'submitting'
  | 'sent_to_bot'
  | 'answered_in_orca'
  | 'replaced'
  | 'expired'
  | 'closed'

export type LockedCardParams = {
  cardId: string
  title: string
  botName: string
  status: LockedCardStatus
  actorLabel?: string
  summaryLines?: string[]
}

export type GoogleChatCardV2 = {
  cardId: string
  card: {
    header: {
      title: string
      subtitle?: string
    }
    sections: Array<{
      header?: string
      widgets: Array<Record<string, unknown>>
    }>
  }
}

export function escapeCardHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function clampText(text: string, maxChars: number): string {
  const clean = text.trim()
  if (clean.length <= maxChars) return clean
  return `${clean.slice(0, Math.max(0, maxChars - 1))}…`
}

function countWidgets(cardsV2: GoogleChatCardV2[]): number {
  let total = 0
  for (const c of cardsV2) {
    for (const s of c.card.sections) {
      total += s.widgets.length
    }
  }
  return total
}

function byteSize(cardsV2: GoogleChatCardV2[]): number {
  return Buffer.byteLength(JSON.stringify(cardsV2), 'utf8')
}

function fitBudget(cardsV2: GoogleChatCardV2[], fallback: GoogleChatCardV2[]): GoogleChatCardV2[] {
  if (byteSize(cardsV2) <= MAX_CARD_BYTES && countWidgets(cardsV2) <= MAX_CARD_WIDGETS) {
    return cardsV2
  }
  return fallback
}

export function buildReadOnlyNeedsYouCard(params: NeedsYouCardParams): GoogleChatCardV2[] {
  const build = (includeDetails: boolean): GoogleChatCardV2[] => {
    const sections: GoogleChatCardV2[number]['card']['sections'] = []
    if (params.decisions.length === 0 && params.questionText?.trim()) {
      sections.push({
        widgets: [
          {
            textParagraph: {
              text: escapeCardHtml(clampText(params.questionText, 2000))
            }
          }
        ]
      })
    }
    params.decisions.forEach((d, idx) => {
      const widgets: Array<Record<string, unknown>> = [
        {
          textParagraph: {
            text: `<b>${idx + 1}. ${escapeCardHtml(clampText(d.question, 220))}</b>`
          }
        }
      ]
      if (d.options.length > 0) {
        const lines = d.options.map((opt, optIdx) => {
          const rec = opt.recommended ? ' <i>(Recommended)</i>' : ''
          const detail =
            includeDetails && opt.detail
              ? ` — ${escapeCardHtml(clampText(opt.detail, 90))}`
              : ''
          return `${optIdx + 1}) ${escapeCardHtml(clampText(opt.label, 120))}${rec}${detail}`
        })
        widgets.push({
          textParagraph: { text: lines.join('<br>') }
        })
      }
      sections.push({ widgets })
    })
    sections.push({
      widgets: [
        {
          textParagraph: {
            text: `<i>${escapeCardHtml(params.footerHint ?? 'Answer in Orca (read-only mirror).')}</i>`
          }
        }
      ]
    })
    return [
      {
        cardId: params.cardId,
        card: {
          header: {
            title: clampText(params.title, 120),
            subtitle: `${params.botName} · ${params.hostLabel} · Item #${params.itemNumber}`
          },
          sections
        }
      }
    ]
  }

  const full = build(true)
  if (byteSize(full) <= MAX_CARD_BYTES && countWidgets(full) <= MAX_CARD_WIDGETS) {
    return full
  }
  const compact = build(false)
  const minimal: GoogleChatCardV2[] = [
    {
      cardId: params.cardId,
      card: {
        header: {
          title: clampText(params.title, 100),
          subtitle: `${params.botName} · Item #${params.itemNumber}`
        },
        sections: [
          {
            widgets: [
              {
                textParagraph: {
                  text:
                    params.decisions.length === 0 && params.questionText?.trim()
                      ? `${escapeCardHtml(clampText(params.questionText, 300))}<br><i>Answer in Orca (read-only mirror).</i>`
                      : `${params.decisions.length} decision(s) waiting in Orca.<br><i>Answer in Orca (read-only mirror).</i>`
                }
              }
            ]
          }
        ]
      }
    }
  ]
  return fitBudget(compact, minimal)
}

export function buildInteractiveQuestionCard(params: InteractiveCardParams): GoogleChatCardV2[] {
  const revisionStr = String(params.revision)
  const isSingleSimpleChoice =
    params.decisions.length === 1 &&
    !params.decisions[0].multi &&
    params.decisions[0].options.length > 0 &&
    params.decisions[0].options.length <= 4

  if (isSingleSimpleChoice) {
    const decision = params.decisions[0]
    const card: GoogleChatCardV2[] = [
      {
        cardId: params.cardId,
        card: {
          header: {
            title: clampText(params.title, 120),
            subtitle: params.subtitle ?? params.botName
          },
          sections: [
            {
              widgets: [
                {
                  textParagraph: {
                    text: escapeCardHtml(clampText(decision.question, 400))
                  }
                },
                {
                  buttonList: {
                    buttons: decision.options.map((opt, idx) => ({
                      text: clampText(
                        opt.recommended ? `${opt.label} (Recommended)` : opt.label,
                        48
                      ),
                      onClick: {
                        action: {
                          function: 'gchat_card_choice',
                          parameters: [
                            { key: 'cardId', value: params.cardId },
                            { key: 'revision', value: revisionStr },
                            { key: 'decisionIndex', value: '0' },
                            { key: 'choiceIndex', value: String(idx) }
                          ]
                        }
                      }
                    }))
                  }
                }
              ]
            }
          ]
        }
      }
    ]
    return fitBudget(
      card,
      buildLockedCard({
        cardId: params.cardId,
        title: params.title,
        botName: params.botName,
        status: 'closed',
        summaryLines: ['Question exceeded Google Chat card size limits. Open Orca to reply.']
      })
    )
  }

  const buildForm = (includeDetails: boolean): GoogleChatCardV2[] => {
    const sections: GoogleChatCardV2[number]['card']['sections'] = []
    params.decisions.forEach((decision, dIdx) => {
      const widgets: Array<Record<string, unknown>> = []
      if (decision.options.length > 0) {
        widgets.push({
          selectionInput: {
            name: `decision_${dIdx}`,
            label: `${dIdx + 1}. ${clampText(decision.question, 160)}`,
            type: decision.multi ? 'CHECK_BOX' : 'RADIO_BUTTON',
            // Never preselect Recommended options to prevent accidental approvals.
            items: decision.options.map((opt, optIdx) => {
              const labelCore = opt.recommended ? `${opt.label} (Recommended)` : opt.label
              const labelWithDetail =
                includeDetails && opt.detail ? `${labelCore} — ${clampText(opt.detail, 70)}` : labelCore
              return {
                text: clampText(labelWithDetail, 120),
                value: String(optIdx),
                selected: false
              }
            })
          }
        })
      } else {
        widgets.push({
          textInput: {
            name: `decision_${dIdx}`,
            label: `${dIdx + 1}. ${clampText(decision.question, 160)}`,
            type: 'MULTIPLE_LINE'
          }
        })
      }
      sections.push({ widgets })
    })

    const count = params.decisions.length
    const submitLabel = count === 1 ? 'Submit answer' : `Submit ${count} answers`
    sections.push({
      widgets: [
        {
          buttonList: {
            buttons: [
              {
                text: submitLabel,
                onClick: {
                  action: {
                    function: 'gchat_card_submit',
                    parameters: [
                      { key: 'cardId', value: params.cardId },
                      { key: 'revision', value: revisionStr },
                      { key: 'decisionCount', value: String(count) }
                    ]
                  }
                }
              }
            ]
          }
        },
        ...(params.allowFreeTextHint
          ? [
              {
                textParagraph: {
                  text: '<i>Selections are not pre-filled. Review each choice before submitting.</i>'
                }
              }
            ]
          : [])
      ]
    })

    return [
      {
        cardId: params.cardId,
        card: {
          header: {
            title: clampText(params.title, 120),
            subtitle: params.subtitle ?? params.botName
          },
          sections
        }
      }
    ]
  }

  const full = buildForm(true)
  if (byteSize(full) <= MAX_CARD_BYTES && countWidgets(full) <= MAX_CARD_WIDGETS) {
    return full
  }
  const compact = buildForm(false)
  return fitBudget(
    compact,
    buildLockedCard({
      cardId: params.cardId,
      title: params.title,
      botName: params.botName,
      status: 'closed',
      summaryLines: [
        `${params.decisions.length} decision(s) exceeded Google Chat card limits. Open Orca to reply.`
      ]
    })
  )
}

function statusHeading(status: LockedCardStatus): string {
  switch (status) {
    case 'submitting':
      return 'Submitting…'
    case 'sent_to_bot':
      return 'Sent to bot'
    case 'answered_in_orca':
      return 'Answered in Orca'
    case 'replaced':
      return 'Replaced by a newer question'
    case 'expired':
      return 'Expired'
    case 'closed':
      return 'Closed'
  }
}

export function buildLockedCard(params: LockedCardParams): GoogleChatCardV2[] {
  const statusLine = params.actorLabel
    ? `<b>${escapeCardHtml(statusHeading(params.status))}</b> — ${escapeCardHtml(clampText(params.actorLabel, 80))}`
    : `<b>${escapeCardHtml(statusHeading(params.status))}</b>`
  const summaryHtml = (params.summaryLines ?? [])
    .slice(0, 12)
    .map((line) => escapeCardHtml(clampText(line, 180)))
    .join('<br>')

  const card: GoogleChatCardV2[] = [
    {
      cardId: params.cardId,
      card: {
        header: {
          title: clampText(params.title, 120),
          subtitle: params.botName
        },
        sections: [
          {
            widgets: [
              {
                textParagraph: {
                  text: summaryHtml ? `${statusLine}<br>${summaryHtml}` : statusLine
                }
              }
            ]
          }
        ]
      }
    }
  ]

  if (byteSize(card) <= MAX_CARD_BYTES) return card
  return [
    {
      cardId: params.cardId,
      card: {
        header: {
          title: clampText(params.title, 80),
          subtitle: params.botName
        },
        sections: [{ widgets: [{ textParagraph: { text: statusLine } }] }]
      }
    }
  ]
}
