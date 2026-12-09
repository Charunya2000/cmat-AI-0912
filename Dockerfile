FROM docker-baseimages-test-local.devopsreponp.kp.org/nodesource/nsolid:v22-jod-debian-22.23.1

USER root
RUN mkdir -p /home/node/app /home/nsolid \
 && chown -R nsolid:nsolid /home/node /home/nsolid

WORKDIR /home/node/app

COPY --chown=nsolid:nsolid package*.json ./

USER nsolid
RUN npm install

COPY --chown=nsolid:nsolid . .
RUN npm run build

ENV PORT=8085
EXPOSE 8085

# avoid Vite temp write issues
ENV TMPDIR=/tmp

CMD ["npm", "start"]
LABEL app='nps-cmat-ai-assistant'
