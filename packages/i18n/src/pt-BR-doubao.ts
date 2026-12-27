import type { LocaleStrings } from "./plurals";

/** Doubao CLI strings for pt-BR (merged into ptBR). */
export const ptBRDoubao = {
  "noAi": {
    "notSignedIn": {
      "doubao": "O Doubao não está conectado neste computador. Conecte uma conta Doubao na página de {{name}}."
    },
    "notSignedInOn": {
      "doubao": "O Doubao não está conectado em {{computer}}. Conecte uma conta Doubao na página de {{name}}."
    }
  },
  "connectAi": {
    "title": {
      "doubao": "Conecte sua conta Doubao"
    },
    "plan": {
      "doubao": {
        "title": "Sua conta Doubao",
        "tiers": "Uma assinatura ou sua chave de API"
      }
    },
    "otherAccount": {
      "doubao": "O Doubao entrou como {{email}}, não como {{account}}. Saia na página do Doubao e tente de novo."
    }
  },
  "agentPage": {
    "work": {
      "brain": {
        "add": {
          "title": {
            "doubao": "Adicionar uma conta Doubao"
          },
          "stepOne": {
            "doubao": "A conta com que o Doubao pensa"
          },
          "open": {
            "doubao": "Entrar com Doubao"
          },
          "doubaoFinish": "Entre na página do Doubao. A conexão em {{computer}} termina sozinha.",
          "duplicate": {
            "doubao": "O Doubao entrou como {{account}}, uma conta que você já conectou. Para usar outra, saia na página do Doubao e tente de novo."
          }
        }
      }
    }
  },
  "aiAccounts": {
    "connect": {
      "doubao": "Doubao"
    }
  },
  "brain": {
    "line": {
      "doubao": "{{model}} na sua conta Doubao",
      "doubaoOf": "{{model}} na conta Doubao de {{owner}}",
      "doubaoAuto": "Conta Doubao",
      "doubaoAutoOf": "A conta Doubao de {{owner}}"
    },
    "card": {
      "doubao": "Doubao CLI"
    },
    "doubaoText": "Usa a conta Doubao de quem conectou o computador.",
    "summary": {
      "doubao": "Doubao CLI · {{model}}"
    }
  },
  "machines": {
    "oneClick": {
      "tools": {
        "doubao": "Doubao CLI"
      }
    },
    "access": {
      "tool": {
        "doubao": "Doubao CLI"
      },
      "toolText": {
        "doubao": "Como o Claude Code, com a sua conta Doubao. Só nas pastas permitidas."
      }
    }
  }
} as const satisfies LocaleStrings;
